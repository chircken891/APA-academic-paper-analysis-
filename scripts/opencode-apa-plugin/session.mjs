import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { budgetReplyPattern, createBridge } from "./bridge.mjs"
import { continuationLimitReply } from "./bridge-continuation.mjs"
import { hostScopeReply } from "./bridge-host-api.mjs"
import { createRoles, roleOperations } from "./roles.mjs"

const skillName = "academic-paper-analysis"
const restriction = "APA_READING_RESTRICTED"
const statusTool = "apa_status"
const stepTool = "apa_step"
const roleTool = "apa_reading_role"
const notice = "APA 阅读仅接收本机 PDF 文件路径。请保存附件后，在新会话提供该 PDF 的绝对路径。"
const proceed = "继续"
const exactControlReply = /^(?:继续|取消(?:本篇|本次)?(?:\s*APA\s*)?阅读|授权 OpenCode Go 角色 [a-z-]+(?:,[a-z-]+)*[，,]\s*最多 [1-9]\d* 项任务[，,]\s*每项 [1-9]\d* 次请求[，,]\s*每次 [1-9]\d* tokens|原文语言[：:]\s*(?:英语|中文|en|zh-CN)|批准(?:重绑|修订)(?:\s.*)?|批准续接 sha256:[a-f0-9]{64}|重绑\s+\S.*)$/u
const isControlReply = (text) => Buffer.byteLength(text) <= 4096 && (exactControlReply.test(text) || budgetReplyPattern.test(text)
  || hostScopeReply.test(text) || continuationLimitReply.test(text))
const operations = [
  "prepare", "create", "next", "resume", "preflight", "inspect-candidate", "inspect-continuation", "annotate-review-scope", "authorize-continuation", "inspect-action", "read-response",
  "execute-external", "render-assets", "renderer-repair", "inspect-rebind", "rebind",
  "prepare-publication", "approve", "batch-prepare", "batch-status", "inspect-knowledge", "user-revision", "cancel",
]

export function readingPaths(text) {
  if (typeof text !== "string" || text.length > 16384) return []
  const matches = text.matchAll(/(?:["“'‘`])((?:[a-z]:[\\/]|\/)[^"”'’`\r\n]+?\.pdf)(?:["”'’`])|((?:(?<![a-z0-9])[a-z]:[\\/]|(?<![\p{L}\p{N}/:])\/)[^\r\n"”'’`<>|，,；;、]*?\.pdf)(?=$|[\s，,；;、。)）\]])/giu)
  return [...new Set(Array.from(matches, (match) => match[1] ?? match[2]))]
}

function activationBudgetReply(text) {
  const lines = text.split(/\r?\n/u)
  const budget = lines.pop()
  if (Buffer.byteLength(budget) > 4096 || !budgetReplyPattern.test(budget)) return undefined
  if (lines.some((line) => budgetReplyPattern.test(line.trim()) || /^[ \t]{0,3}(?:>|`{3,}|~{3,})/u.test(line))) return undefined
  return readingPaths(lines.findLast((line) => line.trim())).length ? budget : undefined
}

export function readingIntent(prompt) {
  const sourcePaths = readingPaths(prompt.text)
  const batch = /^\s*(?:请\s*)?(?:用|使用)\s*APA\s*阅读批次\s+([A-Za-z0-9][A-Za-z0-9_-]{0,95})\s+第\s*([1-9]\d*)\s*篇\s*$/u.exec(prompt.text ?? "")
  const batchMember = batch && Number.isSafeInteger(Number(batch[2])) ? { batchId: batch[1], memberIndex: Number(batch[2]) } : undefined
  const selected = prompt.skills?.some(({ id }) => id === skillName)
  const request = /^\s*(?:请\s*)?(?:(?:用|使用)\s*APA\s*(?:分析|阅读|精读)|APA\s*(?:分析|阅读|精读)|use\s+APA\s+to\s+(?:analy[sz]e|read)\b)/iu
  const natural = request.test(prompt.text ?? "") && (sourcePaths.length > 0 || prompt.files?.length)
  const description = sourcePaths.reduce((text, file) => text.replace(file, ""), prompt.text ?? "")
  const sourceMode = sourcePaths.length > 1 && /补充材料|supplement(?:ary materials?|s)\b/iu.test(description)
    ? "supplements" : undefined
  return { selected: Boolean(selected), natural: Boolean(natural || batchMember), sourcePaths, sourceMode, batchMember }
}

export function pauseReplyAfterNotice(binding, current, messageID) {
  const seen = binding?.pauseNotice
  const reply = binding?.admissions?.find((item) => item.messageID === messageID)
  if (!seen || !current || seen.pauseID !== current.pause_id || seen.boundaryID !== current.boundary_id
    || seen.runID !== current.run_id || current.host_session_id !== binding.sessionID
    || !Number.isSafeInteger(seen.sequence) || !Number.isSafeInteger(reply?.sequence)
    || reply.sequence <= seen.sequence || reply.text !== proceed || reply.delivered !== true) return null
  return { messageID, sessionID: binding.sessionID, text: reply.text, pauseID: seen.pauseID }
}

function pathIdentity(value) {
  const normalized = path.resolve(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function sessionQueue() {
  const pending = new Map()
  return async (key, operation) => {
    const previous = pending.get(key) ?? Promise.resolve()
    const result = previous.catch(() => {}).then(operation)
    pending.set(key, result)
    try {
      return await result
    } finally {
      if (pending.get(key) === result) pending.delete(key)
    }
  }
}

function appendRecent(items, item) {
  return [...(items ?? []).filter((previous) => previous.messageID !== item.messageID).slice(-39), item]
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 512)
}

function textResult(data, metadata) {
  const content = typeof data === "string" ? data : JSON.stringify(data)
  if (Buffer.byteLength(content) > 8192) throw new Error("APA_RESPONSE_LIMIT：受控操作返回超过 8192 字节。")
  return { content, ...(metadata ? { metadata } : {}) }
}

function objectInput(properties = {}, required = []) {
  return { type: "object", properties, required, additionalProperties: false }
}

export async function setupReadingPermissions(ctx, { publicationEvidenceMode } = {}) {
  const directory = await realpath(ctx.location.project.directory)
  const projectID = createHash("sha256").update(pathIdentity(directory)).digest("hex")
  const key = (sessionID) => `p1/${projectID}/${sessionID}`
  const bindingQueue = sessionQueue()
  const controllerQueue = sessionQueue()
  const hostContexts = new Map()
  const options = ctx.options ?? {}
  const bridge = createBridge({ directory, options, publicationEvidenceMode })
  const getSession = (sessionID) => ctx.session.get({ sessionID })
  const getMessages = (sessionID) => ctx.session.context({ sessionID })
  const loadBinding = (sessionID) => ctx.storage.get(key(sessionID))
  const updateBinding = (sessionID, update) => bindingQueue(sessionID, async () => {
    const existing = await loadBinding(sessionID)
    const binding = await update(existing)
    if (binding === undefined) {
      if (existing !== undefined) await ctx.storage.remove(key(sessionID))
    } else {
      await ctx.storage.set(key(sessionID), JSON.parse(JSON.stringify({ ...binding, sessionID })))
    }
    return binding
  })
  const roles = createRoles({ directory, ctx, bridge, loadBinding, updateBinding, getSession, getMessages })
  const directToolAllow = new Set([statusTool, stepTool, roleTool, "subagent"])
  const roleToolAllow = new Set([statusTool, roleTool, "read", "write"])

  async function markSession(session, activationMessageID) {
    const { apaReadingPermissions, ...metadata } = session.metadata ?? {}
    if (activationMessageID) metadata.apaReadingPermissions = { projectID, sessionID: session.id, activationMessageID }
    if (activationMessageID || apaReadingPermissions) await ctx.session.update({ sessionID: session.id, metadata })
  }

  async function projectSkill() {
    const result = await ctx.skill.list()
    const candidate = result.data.find(({ id }) => id === skillName)
    if (!candidate || candidate.name !== skillName) return null
    const expected = path.join(directory, ".agents", "skills", skillName, "SKILL.md")
    try {
      const source = await realpath(candidate.path)
      return pathIdentity(source) === pathIdentity(expected) ? candidate : null
    } catch {
      return null
    }
  }

  async function bindingFor(sessionID, visited = new Set()) {
    const stored = await loadBinding(sessionID)
    if (stored) return stored
    if (visited.has(sessionID)) throw new Error(`${restriction}：宿主会话存在循环关联。`)
    visited.add(sessionID)
    const session = await getSession(sessionID)
    if (!session || session.id !== sessionID) throw new Error(`${restriction}：无法确认宿主会话身份。`)
    const marker = session.metadata?.apaReadingPermissions
    if (marker?.projectID === projectID && marker.sessionID === sessionID)
      return { sessionID, kind: "recovery", activationMessageID: marker.activationMessageID }
    if (session.fork?.sessionID) {
      const origin = await bindingFor(session.fork.sessionID, visited)
      if (origin) return updateBinding(sessionID, (existing) => existing ?? ({
        sessionID, kind: "fork", originSessionID: origin.originSessionID ?? origin.sessionID,
      }))
    }
    if (!session.parentID) return undefined
    const parent = await bindingFor(session.parentID, visited)
    if (!parent) return undefined
    const child = await roles.bindChild({ session, parentBinding: parent })
    if (child) return updateBinding(sessionID, (existing) => existing ?? child)
    return { sessionID, kind: "child-pending", parentSessionID: parent.sessionID }
  }

  function hostFor(binding, toolContext) {
    let previous = structuredClone(binding)
    return {
      ctx,
      sessionID: binding.sessionID,
      getSession,
      getMessages,
      signal: toolContext?.signal ?? toolContext?.abort,
      hostContext: hostContexts.get(binding.sessionID) ?? binding.hostContext,
      saveBinding: async (proposed = binding) => {
        const saved = await updateBinding(binding.sessionID, (current) => {
          if (!current) throw new Error(`${restriction}：准备或运行关联已失效。`)
          if (current.activationMessageID !== previous.activationMessageID)
            throw new Error(`${restriction}：宿主已切换阅读关联。`)
          const result = { ...current }
          for (const name of new Set([...Object.keys(previous), ...Object.keys(proposed)])) {
            if (JSON.stringify(previous[name]) === JSON.stringify(proposed[name])) continue
            if (Object.hasOwn(proposed, name)) result[name] = proposed[name]
            else delete result[name]
          }
          return result
        })
        previous = structuredClone(proposed)
        return saved
      },
    }
  }

  function integrateAdmission(binding, info) {
    const original = binding.admissions?.find((item) => item.messageID === info.messageID)
    const admission = { ...original, ...info }
    binding.admissions = appendRecent(binding.admissions, admission)
    if (admission.messageID === binding.activationMessageID && Number.isSafeInteger(admission.sequence))
      binding.activationSequence = admission.sequence
    const proposed = binding.pendingInput?.find((item) => item.messageID === admission.messageID)
    if (proposed && admission.delivered) {
      if (binding.activationMessageID === admission.messageID) binding.activationConfirmed = true
      if (!binding.sourcePaths?.length && !binding.runRoot && proposed.sourcePaths.length) {
        binding.sourcePaths = proposed.sourcePaths
        binding.sourceMode = proposed.sourceMode
      }
      if (proposed.batchMember && binding.activationMessageID === admission.messageID && !binding.runId && !binding.batchMember)
        binding.batchMember = proposed.batchMember
      if (binding.activationConfirmed && binding.state === "preparing" && (binding.sourcePaths?.length || binding.batchMember))
        binding.state = "restricted"
      binding.pendingInput = binding.pendingInput.filter((item) => item.messageID !== admission.messageID)
    }
    const afterActivation = admission.afterActivation || (Number.isSafeInteger(binding.activationSequence)
      && Number.isSafeInteger(admission.sequence) && admission.sequence > binding.activationSequence)
    if (binding.activationConfirmed && afterActivation && admission.delivered && admission.text && isControlReply(admission.text))
      binding.admittedMessages = appendRecent(binding.admittedMessages, { messageID: admission.messageID, text: admission.text })
    return binding
  }

  async function hydrateAdmissions(binding) {
    if (binding.kind !== "main") return binding
    const history = await getMessages(binding.sessionID)
    const activationIndex = history.findIndex((item) => item.id === binding.activationMessageID)
    const verified = history.flatMap((item, index) => {
      if (item.type !== "user" || item.files?.length > 0) return []
      const text = item.text?.trim() ?? ""
      const afterActivation = activationIndex >= 0 && index > activationIndex
      const initialBudget = index === activationIndex ? activationBudgetReply(text) : undefined
      if (initialBudget || binding.pendingInput?.some(({ messageID }) => messageID === item.id) ||
        (afterActivation || binding.admissions?.some(({ messageID }) => messageID === item.id)) && isControlReply(text))
        return [{ item, text, afterActivation, initialBudget }]
      return []
    })
    if (!verified.length) return binding
    return updateBinding(binding.sessionID, (current) => {
      if (!current) return current
      for (const { item, text, afterActivation, initialBudget } of verified) {
        integrateAdmission(current, { messageID: item.id, ...(isControlReply(text) ? { text } : {}),
          ...(afterActivation ? { afterActivation } : {}), delivered: true })
        if (initialBudget && current.activationConfirmed && current.activationMessageID === item.id) {
          current.admittedMessages = [{ messageID: item.id, text: initialBudget },
            ...(current.admittedMessages ?? []).filter(({ messageID }) => messageID !== item.id).slice(-39)]
        }
      }
      return current
    })
  }

  async function consumeMatchingReply(binding, messageID) {
    if (!binding?.runId || !binding?.runRoot || binding.state === "attachment-rejected") return
    if (!binding.pauseNotice) return
    const { pause } = await bridge.inspectPause(binding)
    const reply = pauseReplyAfterNotice(binding, pause, messageID)
    if (!reply) return
    const host = hostFor(binding)
    const outcome = await bridge.consumePause(binding, reply, host)
    await host.saveBinding()
    if (!outcome || outcome.reply_error || outcome.pending_pause?.pause_id === reply.pauseID ||
      (await bridge.inspectPause(binding)).pause?.pause_id === reply.pauseID) return
    await updateBinding(binding.sessionID, (current) => current && ({
      ...current, pauseNotice: null, lastPauseReply: { messageID, pauseID: reply.pauseID },
    }))
  }

  async function handleHostEvent(event) {
    const data = event.data
    const sessionID = data?.sessionID
    if (!sessionID) return
    const binding = await loadBinding(sessionID)
    if (!binding || binding.kind !== "main") return
    const sequence = event.durable?.aggregateID === sessionID ? event.durable.seq : undefined
    if (!Number.isSafeInteger(sequence)) return
    if (event.type === "session.inbox.enqueued" && data.item?.type === "user") {
      const text = data.item.payload.text?.trim() ?? ""
      if (!binding.pendingInput?.some(({ messageID }) => messageID === data.inboxID) && !isControlReply(text)) return
      await updateBinding(sessionID, (current) => current && integrateAdmission(current, {
        messageID: data.inboxID, sequence, ...(isControlReply(text) ? { text } : {}),
      }))
    } else if (event.type === "session.inbox.delivered") {
      const current = await updateBinding(sessionID, (current) => {
        if (!current?.admissions?.some(({ messageID }) => messageID === data.inboxID)) return current
        return integrateAdmission(current, { messageID: data.inboxID, delivered: true })
      })
      if (current?.pauseNotice && current.admissions?.some((item) => item.messageID === data.inboxID && item.text === proceed))
        void controllerQueue(sessionID, async () => consumeMatchingReply(await loadBinding(sessionID), data.inboxID))
          .catch((error) => console.warn("APA_PAUSE_REPLY_RECONCILE", safeMessage(error)))
    } else if (event.type === "session.inbox.cancelled") {
      await updateBinding(sessionID, (current) => current && ({
        ...current,
        pendingInput: (current.pendingInput ?? []).filter(({ messageID }) => messageID !== data.inboxID),
        admissions: (current.admissions ?? []).filter(({ messageID }) => messageID !== data.inboxID),
      }))
    } else if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
      const shown = data.metadata?.apaPauseNotice
      await updateBinding(sessionID, (current) => {
        if (!current) return current
        if (event.type === "session.tool.success" && data.executed && current.skillCallID === data.id)
          current.activationSequence = sequence
        const pending = current.pendingPauseNotices?.find(({ toolCallID }) => toolCallID === data.id)
        if (!pending) return current
        current.pendingPauseNotices = current.pendingPauseNotices.filter(({ toolCallID }) => toolCallID !== data.id)
        if (event.type === "session.tool.success" && shown?.pauseID === pending.pauseID
          && current.pauseNotice?.pauseID !== pending.pauseID) {
          current.pauseNotice = { ...pending, sequence, messageID: data.assistantMessageID }
        }
        return current
      })
      await roles.recordHostEvent?.({ binding, event })
    }
  }

  async function promptHook(event) {
    const session = await getSession(event.sessionID)
    if (session.parentID) {
      const parentBinding = await bindingFor(session.parentID)
      if (parentBinding?.kind === "main") await roles.onPrompt?.({ session, parentBinding, event })
    }
    let binding = await bindingFor(event.sessionID)
    const firstBinding = !binding
    const intent = readingIntent(event.prompt)
    const wanted = intent.selected || intent.natural
    if (!binding && !wanted) return
    const attachmentCount = event.prompt.files?.length ?? 0
    if (attachmentCount > 0) {
      const includesPdf = event.prompt.files.some(file => file.mediaType === "application/pdf" || file.mime === "application/pdf"
        || /\.pdf$/iu.test(file.name ?? file.filename ?? "") || file.uri?.startsWith("data:application/pdf;"))
      event.prompt.files = []
      event.prompt.skills = []
      event.prompt.text = notice
      if (!binding) binding = await updateBinding(event.sessionID, (current) => current ?? ({
        sessionID: event.sessionID, kind: "main", state: "attachment-rejected",
        activationMessageID: event.messageID, sourcePaths: [],
      }))
      else if (includesPdf && binding.kind === "main") {
        binding = await updateBinding(event.sessionID, current => ({ ...current, state: "attachment-rejected" }))
      }
      if (firstBinding) await markSession(session, binding.activationMessageID)
      event.metadata = { ...event.metadata, apaReadingPermissions: {
        status: "attachment-rejected", removedAttachmentCount: attachmentCount,
        activationMessageID: binding.activationMessageID,
      } }
      return
    }
    if (binding && binding.kind !== "main") {
      event.prompt.skills = []
      return
    }
    if (binding?.state === "attachment-rejected") {
      if (wanted) {
        event.prompt.skills = []
        event.prompt.text = notice
      }
      return
    }
    const skill = wanted ? await projectSkill() : null
    event.prompt.skills = event.prompt.skills?.filter(({ id }) => skill && id === skill.id)
    if (!binding && !skill) {
      event.prompt.skills = event.prompt.skills?.filter(({ id }) => id !== skillName)
      binding = await updateBinding(event.sessionID, (current) => current ?? ({
        sessionID: event.sessionID, kind: "main", state: "skill-unverified",
        activationMessageID: event.messageID, sourcePaths: [],
      }))
    } else if (skill || binding?.state === "preparing" || binding?.state === "restricted") {
      binding = await updateBinding(event.sessionID, (current) => {
        const next = current ?? {
          sessionID: event.sessionID, kind: "main", state: "preparing",
          activationMessageID: event.messageID, sourcePaths: [], trigger: intent.selected ? "skill-selection" : "explicit-request",
        }
        if (!next.sourcePaths?.length && (skill || intent.sourcePaths.length)) {
          next.pendingInput = appendRecent(next.pendingInput, { messageID: event.messageID, sourcePaths: intent.sourcePaths,
            sourceMode: intent.sourceMode, batchMember: intent.batchMember })
        }
        return next
      })
    }
    if (firstBinding && binding) await markSession(session, binding.activationMessageID)
    if (binding) event.metadata = { ...event.metadata, apaReadingPermissions: {
      status: binding.state ?? binding.kind,
      activationMessageID: binding.activationMessageID,
    } }
  }

  async function activateFromTool(event) {
    if (event.tool !== "skill" || event.input?.id !== skillName || !(await projectSkill())) return null
    const history = await getMessages(event.sessionID)
    const lastUser = history.findLast((message) => message.type === "user")
    const sourcePaths = lastUser && !lastUser.files?.length ? readingPaths(lastUser.text) : []
    const binding = await updateBinding(event.sessionID, (current) => current ?? ({
      sessionID: event.sessionID, kind: "main", state: sourcePaths.length ? "restricted" : "preparing",
      sourcePaths, sourceMode: lastUser && readingIntent({text: lastUser.text}).sourceMode,
      activationMessageID: sourcePaths.length && lastUser.id ? lastUser.id : event.messageID, activationConfirmed: true,
      trigger: "skill-tool", skillCallID: event.id,
    }))
    await markSession(await getSession(event.sessionID), binding.activationMessageID)
    return binding
  }

  async function allowed(binding, event) {
    const name = event.tool ?? event.action
    if (!binding) return name !== roleTool && name !== stepTool
    if (name === statusTool) return true
    if (binding.kind === "main" && binding.state !== "attachment-rejected" && binding.state !== "skill-unverified") {
      if (name === stepTool || name === roleTool) return true
      if (name === "skill" && binding.skillCallID) {
        return event.tool ? event.id === binding.skillCallID && event.input?.id === skillName
          : event.source?.id === binding.skillCallID
      }
    }
    if (!["main", "child"].includes(binding.kind)) return false
    if (binding.state === "attachment-rejected" || binding.state === "skill-unverified") return false
    if (binding.kind === "child" && name === roleTool) return true
    return await roles.authorize({ binding, event }) === true
  }

  async function beforeTool(event) {
    let binding = await bindingFor(event.sessionID)
    if (!binding) binding = await activateFromTool(event)
    if (!await allowed(binding, event)) {
      if (event.tool === "subagent" && binding?.kind === "main" && binding.activationConfirmed && !binding.pendingAction) {
        throw new Error(`${restriction}：本篇尚无可派发的角色任务。请先用 apa_step 核对阅读会话，收到 dispatch 后按原参数派发。`)
      }
      if (binding?.kind === "child" && ["read", "write"].includes(event.tool)) {
        throw new Error(`${restriction}：无法在本任务范围内执行 ${event.tool}。请用 apa_reading_role 的 describe-assignment 查看已登记的路径。`)
      }
      throw new Error(`${restriction}：当前会话没有 ${event.tool} 的执行权限。`)
    }
    if (binding) await roles.before?.({ binding, event })
  }

  async function afterTool(event) {
    const binding = await loadBinding(event.sessionID)
    if (!binding) return
    try {
      await roles.after({ binding, event })
    } catch (error) {
      await updateBinding(event.sessionID, (current) => current && ({
        ...current, hostReconciliation: { toolCallID: event.id, reason: safeMessage(error) },
      }))
    }
  }

  async function contextHook(event) {
    const binding = await bindingFor(event.sessionID)
    if (!binding) {
      delete event.tools[stepTool]
      delete event.tools[roleTool]
      return
    }
    const tools = Object.fromEntries(Object.entries(event.tools)
      .filter(([name]) => ["read", "subagent", roleTool].includes(name)).map(([name, tool]) => [name, tool.input]))
    if (binding.kind === "main") hostContexts.set(event.sessionID, { model: event.model, agent: event.agent, tools })
    const limited = binding.kind === "main" && !["attachment-rejected", "skill-unverified"].includes(binding.state)
      ? directToolAllow : binding.kind === "child" ? roleToolAllow : new Set([statusTool])
    for (const name of Object.keys(event.tools)) if (!limited.has(name)) delete event.tools[name]
    let text = "本会话已启用 APA 阅读权限。按冻结动作派发；子任务回传后用 collect 核对验收结果，再用 apa_step next 推进。已批准的修订、重交、渲染和局部复核按返回动作连续执行。审查退回时由 next 或 inspect-continuation 准备提案，直接展示范围、预算和批准语句。若缺工程证据，报告缺失项。遇到已配置的暂停点、需用户决定的动作或无法恢复的错误时告知用户。"
    if (binding.kind === "fork") text = `本分叉仅能查询状态。请返回原会话 ${binding.originSessionID} 继续。`
    if (binding.kind === "main") text += "返回 action_arguments 或 response 时，用其中的操作和引用分页读取，每页按 next_offset 继续，拼接 json_chunk 后解析一次。派发时逐项沿用读回的 arguments，展示续接提案前先读全范围。"
    if (binding.kind === "main") text += "阅读完成后，prepare-publication 可查看精确发布清单。原会话的用户回复发布后，调用 approve；若 approve 先返回清单，展示计数与两项哈希，随后同轮再次调用 approve。"
    if (binding.kind === "child") text = await roles.childInstructions(binding, event.agent)
    if (binding.kind === "child-pending") text = "子任务身份待核对。请等待原会话核对派发回执。"
    if (binding.kind === "recovery") text = "缺少原运行关联。请通过原会话或 APA 运行记录核对恢复位置。"
    if (binding.state === "attachment-rejected") text = `请直接向用户显示这条项目提示。${notice}`
    if (binding.state === "skill-unverified") text = "未确认项目内 academic-paper-analysis 技能来源。请检查项目技能和插件。"
    if (binding.trigger === "skill-tool") text += ` 权限自工具加载技能的消息 ${binding.activationMessageID} 起生效。`
    event.system.push({ type: "text", text })
  }

  async function statusFor(sessionID) {
    const initial = await bindingFor(sessionID)
    if (!initial) return { plugin: "apa-reading-session-permissions", status: "ordinary" }
    if (initial.kind !== "main") {
      const originalSessionID = initial.originSessionID ?? initial.parentSessionID
      const original = originalSessionID ? await loadBinding(originalSessionID) : undefined
      return { status: initial.kind, originalSessionID, run_id: original?.runId,
        ...(initial.kind === "recovery" ? { message: "缺少原运行关联，请核对 APA 运行记录。" } : {}) }
    }
    if (initial.state === "attachment-rejected") return { status: initial.state, message: notice }
    if (initial.state === "skill-unverified") return { status: initial.state, message: "无法确认项目阅读技能。" }
    const binding = await hydrateAdmissions(initial)
    const error = binding.hostReconciliation
    const needsReconciliation = error && binding.roleDispatches?.some((row) => !row.accepted && !row.rejected && (
      !row.received && error.toolCallID && row.toolID === error.toolCallID || error.actionIDs?.includes(row.action.action_id)
    ))
    return { ...(await bridge.invoke({ operation: "status", binding, args: {}, host: hostFor(binding) })),
      permissionStatus: binding.state, activationMessageID: binding.activationMessageID, trigger: binding.trigger,
      source_count: binding.sourcePaths.length,
      ...(needsReconciliation ? { host_reconciliation: { reason: error.reason,
        ...(error.toolCallID ? { toolCallID: error.toolCallID } : {}) } } : {}) }
  }

  async function showPause(result, binding, toolContext) {
    const current = result?.pause ?? result
    if (!current?.pause_id || !current?.boundary_id) return textResult(result)
    const pause = { toolCallID: toolContext.id, pauseID: current.pause_id, boundaryID: current.boundary_id,
      runID: current.run_id ?? binding.runId }
    await updateBinding(binding.sessionID, (latest) => latest && ({
      ...latest, pendingPauseNotices: [...(latest.pendingPauseNotices ?? []).slice(-7), pause],
    }))
    return textResult(result, { apaPauseNotice: pause })
  }

  async function stepFor(args, toolContext) {
    return controllerQueue(toolContext.sessionID, async () => {
      const initial = await bindingFor(toolContext.sessionID)
      if (!initial || initial.kind !== "main" || !(await allowed(initial, { tool: stepTool })))
        throw new Error(`${restriction}：请在原 APA 阅读会话推进。`)
      const binding = await hydrateAdmissions(initial)
      if (!binding?.activationConfirmed) throw new Error("APA_ADMISSION_PENDING：阅读入口尚未成功投递。")
      const reply = binding.admissions?.findLast((item) => item.text === proceed && item.delivered)
      if (reply && !["inspect-rebind", "rebind", "inspect-action", "read-response"].includes(args.operation)) await consumeMatchingReply(binding, reply.messageID)
      const current = await loadBinding(binding.sessionID)
      const host = hostFor(current, toolContext)
      let result = await bridge.invoke({ operation: args.operation, binding: current, args, host })
      await host.saveBinding()
      if (["next", "resume"].includes(args.operation) && result?.action_id
        && (result.action === "wait" || result.code === "APA_ROLE_RETURN_UNAVAILABLE")) {
        let advancement
        try {
          advancement = await roles.advanceTrackedRole(current, result.action_id)
        } catch (error) {
          if (error.code !== "APA_OPENCODE_CLI_HEAP_EXHAUSTED") throw error
          const repair = await bridge.runtimeRepairOffer(current, host)
          if (!repair) throw error
          return textResult({ ...repair, code: error.code })
        }
        const { collection, retry, originalActionID, hostHandle } = advancement
        const field = result.kind === "editor-retry" ? "editor_collection" : "role_collection"
        if (collection?.status === "accepted" || collection?.status === "rejected" || retry?.status === "prepared") {
          const fresh = await loadBinding(current.sessionID)
          const freshHost = hostFor(fresh, toolContext)
          result = { ...(await bridge.invoke({ operation: "next", binding: fresh, args: {}, host: freshHost })), [field]: collection }
          await freshHost.saveBinding()
        } else if (collection?.status === "running") {
          result = { ...result, action: "wait", code: undefined, host_handle: hostHandle, [field]: collection }
        } else if (collection?.status === "incomplete" && originalActionID) {
          result = { ...result, action: retry?.action ?? "reconcile", kind: retry?.kind ?? "role-incomplete",
            code: retry?.code ?? "APA_ROLE_OUTPUT_INCOMPLETE", original_action_id: originalActionID, host_handle: hostHandle,
            message: retry?.message ?? (retry?.code ? "按控制器返回的状态处理原角色任务。"
              : "原角色已结束，指定交付仍不完整。可用 resume-role 按 original_action_id 续接原句柄。"), [field]: collection }
        } else if (collection) {
          result = { ...result, [field]: collection }
        }
      }
      if (current.released === true || result?.releaseAssociation === true) {
        await markSession(await getSession(current.sessionID))
        await updateBinding(current.sessionID, () => undefined)
        return textResult(result)
      }
      return showPause(await bridge.boundResponse(current, result), current, toolContext)
    })
  }

  const abort = new AbortController()
  const events = ctx.event.subscribe({
    types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
      "session.tool.success", "session.tool.failed"],
    signal: abort.signal,
  })
  const monitor = (async () => {
    for await (const event of events) {
      try {
        await handleHostEvent(event)
      } catch (error) {
        console.warn("APA_HOST_EVENT_RECONCILE", safeMessage(error))
      }
    }
  })().catch((error) => {
    if (!abort.signal.aborted) console.warn("APA_HOST_EVENT_STREAM", safeMessage(error))
  })

  await ctx.tool.transform((editor) => {
    editor.add({
      name: statusTool, input: objectInput(), options: { codemode: false },
      description: "查看当前 OpenCode 会话是否启用 APA 阅读权限，以及本篇的短状态。",
      execute: async (_args, toolContext) => {
        const current = await loadBinding(toolContext.sessionID)
        if (current?.publicationWait) return textResult({ run_id: current.runId, status: current.lastAction?.status,
          permissionStatus: current.state, publication: current.publicationWait })
        return controllerQueue(toolContext.sessionID, async () => {
          const result = await statusFor(toolContext.sessionID)
          const binding = result.pause ? await loadBinding(toolContext.sessionID) : undefined
          return binding ? showPause(result, binding, toolContext) : textResult(result)
        })
      },
    })
    editor.add({
      name: stepTool,
      input: objectInput({ operation: { type: "string", enum: operations },
        member_index: { type: "integer", minimum: 1 },
        total_limit: { type: "integer", minimum: 1, description: "inspect-continuation 核对与用户在原会话实际选择一致的总上限" },
        resume_verifier: { type: "boolean", description: "inspect-continuation 在需原 Verifier 补注范围时核对续接预算" },
        action_id: { type: "string", maxLength: 512, description: "inspect-action 使用返回的待派发动作 ID" },
        response_id: { type: "string", pattern: "^sha256:[a-f0-9]{64}$", description: "read-response 使用返回的回执指纹" },
        offset: { type: "integer", minimum: 0, description: "分页时传入上一页返回的 next_offset" },
        proposal_path: { type: "string", description: "inspect-rebind 使用的本项目 Eval/engineering 内重绑提案文件路径" },
        annotations: { type: "array", minItems: 1, description: "annotate-review-scope 使用，按 routing 补入已有证据可明确定位的 repair_scope",
          items: objectInput({
            issue_id: { type: "string" },
            fields: objectInput({ repair_scope: objectInput({
              status: { type: "string", enum: ["located"] },
              section_ids: { type: "array", items: { type: "string" } },
              knowledge_ids: { type: "array", items: { type: "string" } },
              visual_ids: { type: "array", items: { type: "string" } },
              editor_fields: { type: "array", items: { type: "string" } },
              chart_panels: { type: "array", minItems: 1, items: objectInput({
                visual_id: { type: "string" }, panel: { type: ["string", "null"] },
              }, ["visual_id", "panel"]) },
            }, ["status", "section_ids", "knowledge_ids", "visual_ids", "editor_fields"]) }, ["repair_scope"]),
          }, ["issue_id", "fields"]),
        },
      }, ["operation"]),
      options: { codemode: false },
      description: "按当前 APA 阅读待办执行操作。用户回复「批准重绑 <哈希>」或附上提案相对路径时，直接调用 rebind 核验提案和批准，再沿原主会话 resume。新会话收到已有运行号时，请用户打开原主会话。",
      execute: stepFor,
    })
    editor.add({
      name: roleTool,
      input: objectInput({ operation: { type: "string", enum: roleOperations },
        source: { type: "string" }, page: { type: "integer", minimum: 1 },
        regions: { type: "array", minItems: 1, maxItems: 30, items: objectInput({
          id: { type: "string" }, path: { type: "string", description: "输出 PNG 文件名" },
          page: { type: "integer", minimum: 1 }, bbox: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" }, description: "PDF 点坐标 [x0,y0,x1,y1]" },
          dpi: { type: "integer", minimum: 72, maximum: 600 }, rotation: { type: "integer", enum: [0, 90, 180, 270] },
        }, ["id", "path", "page", "bbox"]) }, action_id: { type: "string" },
        feedback: { type: "string", maxLength: 1600, description: "resume-role 时传给原角色的具体修订说明" },
        path: { type: "string" }, content: { type: "string" }, offset: { type: "integer", minimum: 1 },
        section_id: { type: "string", description: "定点修订时，供 read-assignment 读取冻结基线的小节 ID" },
        section_updates: { type: "array", minItems: 1, description: "submit-output 的定点修订，可保留基线的其他内容",
          items: objectInput({ section_id: { type: "string" }, heading: { type: "string" },
            paragraphs: { type: "array", minItems: 1, items: { type: "string" } },
            gap_ids: { type: "array", items: { type: "string" } } }, ["section_id"]) },
        column: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 2000 } }, ["operation"]),
      options: { codemode: false },
      description: "子代理用 describe-assignment 查看材料和输出，用 read-assignment 分页读取，并核对原页、资源或翻译检查点。原会话用 collect 接收角色结果。",
      execute: async (args, toolContext) => {
        const binding = await bindingFor(toolContext.sessionID)
        if (!binding || !await allowed(binding, { tool: roleTool })) throw new Error(restriction)
        const invoke = () => roles.operate({ binding, operation: args.operation, args, context: toolContext })
        return binding.kind === "main" ? controllerQueue(binding.sessionID, invoke) : invoke()
      },
    })
  })
  await ctx.session.hook("prompt", promptHook)
  await ctx.session.hook("fork", ({ sessionID }) => bindingFor(sessionID).then(() => {}))
  await ctx.session.hook("context", contextHook)
  await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
    const binding = await loadBinding(sessionID)
    if (binding?.kind !== "main") return
    let actionIDs = []
    try {
      await controllerQueue(sessionID, async () => {
        const current = await hydrateAdmissions(await loadBinding(sessionID) ?? binding)
        const reply = current.admissions?.findLast((item) => item.text === proceed && item.delivered)
        if (reply) await consumeMatchingReply(current, reply.messageID)
        actionIDs = (current.roleDispatches ?? []).filter((dispatch) => !dispatch.accepted && !dispatch.rejected)
          .map((dispatch) => dispatch.action.action_id)
        if (actionIDs.length) await roles.operate({ binding: current, operation: "collect" })
      })
    } catch (error) {
      if (!actionIDs.length) {
        console.warn("APA_IDLE_RECONCILE", safeMessage(error))
        return
      }
      await updateBinding(sessionID, (current) => current && ({
        ...current, hostReconciliation: { actionIDs, reason: safeMessage(error) },
      }))
    }
  })
  await ctx.session.hook("title", async (event) => {
    if ((await loadBinding(event.sessionID))?.state === "attachment-rejected") event.result = "APA 阅读附件提示"
  })
  await ctx.tool.hook("execute.before", beforeTool)
  await ctx.tool.hook("execute.after", afterTool)
  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect === "deny") return
    try {
      if (await allowed(await bindingFor(event.sessionID), event)) return
    } catch {
      // A missing host association cannot grant a material operation.
    }
    event.effect = "deny"
    event.message = `${restriction}：当前会话没有 ${event.action} 的资源权限。`
  })
  return async () => {
    abort.abort()
    await monitor
  }
}
