import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { budgetReplyPattern, createBridge, externalPattern } from "./bridge.mjs"
import { continuationLimitReply } from "./bridge-continuation.mjs"
import { hostScopeReply } from "./bridge-host-api.mjs"
import { readingDirectoryInputs } from "./bridge-sources.mjs"
import { createPreparseWake } from "./preparse-wake.mjs"
import { createRoles, roleOperations } from "./roles.mjs"
import { getPluginInstanceEvidence } from "./package-evidence.mjs"

const skillName = "academic-paper-analysis"
const restriction = "APA_READING_RESTRICTED"
const statusTool = "apa_status"
const stepTool = "apa_step"
const roleTool = "apa_reading_role"
const notice = "APA 阅读仅接收本机 PDF 文件路径。请保存附件后，在新会话提供该 PDF 的绝对路径。"
const proceed = "继续"
const sourceConfirmationPattern = /^(?:(?:主文|论文|排除)\s*[#＃]?\d|只处理已确认(?:的)?论文)/u
const languageLine = /^(?:第\s*[1-9]\d*\s*篇\s*)?原文语言[：:]\s*(?:英语|中文|en|zh-CN)$/u
const languageReply = text => text.split(/[；;\r\n]+/u).every(line => languageLine.test(line.trim()))
const isSourceAuthorization = text => budgetReplyPattern.test(text) || hostScopeReply.test(text) || externalPattern.test(text)
const exactControlReply = /^(?:继续|取消(?:本篇|本次)?(?:\s*APA\s*)?阅读|(?:第\s*[1-9]\d*\s*篇\s*)?原文语言[：:]\s*(?:英语|中文|en|zh-CN)|批准重试解析(?:第\s*[1-9]\d*\s*篇)?|终止解析第\s*[1-9]\d*\s*篇|批准(?:重绑|修订)(?:\s.*)?|批准续接 sha256:[a-f0-9]{64}|重绑\s+\S.*)$/u
const isControlReply = (text) => Buffer.byteLength(text) <= 4096 && (exactControlReply.test(text) || budgetReplyPattern.test(text)
  || hostScopeReply.test(text) || externalPattern.test(text) || sourceConfirmationPattern.test(text) ||
  languageReply(text) || continuationLimitReply.test(text))
const operations = [
  "inspect-sources", "group-sources", "prepare", "create", "next", "resume", "preflight", "inspect-candidate", "inspect-continuation", "annotate-review-scope", "inspect-repair-scope", "amend-repair-scope", "authorize-continuation", "inspect-action", "read-response",
  "execute-external", "render-assets", "renderer-repair", "inspect-rebind", "rebind",
  "prepare-publication", "approve", "batch-prepare", "batch-status", "inspect-knowledge", "user-revision", "retry-parse", "cancel",
]

const localSourcePattern = /(?:["“'‘`])((?:[a-z]:[\\/]|\/)[^"”'’`\r\n]+?\.(?:pdf|docx))(?:["”'’`])|((?:(?<![a-z0-9])[a-z]:[\\/]|(?<![\p{L}\p{N}/:])\/)[^\r\n"”'’`<>|，,；;、]*?\.(?:pdf|docx))(?=$|[\s，,；;、。)）\]])/giu

export function readingPaths(text) {
  if (typeof text !== "string" || text.length > 16384) return []
  return [...new Set(Array.from(text.matchAll(localSourcePattern), match => match[1] ?? match[2]))]
}

// Tokenize paths before interpreting labels: a filename can contain “主文” or “第二篇”.
function sourceGroups(text, paths) {
  if (!paths.length || /[\u0000\u0001]/u.test(text)) return {}
  const files = []
  let message = text.replace(localSourcePattern, (_match, quoted, plain) => {
    files.push(quoted ?? plain)
    return "\u0000" + (files.length - 1) + "\u0001"
  })
  for (const file of [...paths].sort((a, b) => b.length - a.length)) {
    if (files.includes(file)) continue
    const id = files.push(file) - 1
    message = message.replaceAll(file, "\u0000" + id + "\u0001")
  }
  const fromTokens = value => [...value.matchAll(/\u0000(\d+)\u0001/gu)].map(match => files[Number(match[1])])
  const chunks = message.split(/(?:第\s*[一二三四五六七八九十百\d]+\s*篇|论文\s*\d+)\s*[：:]?\s*/u)
    .filter(chunk => chunk.includes("\u0000"))
  const papers = []
  for (const chunk of chunks) {
    const segments = chunk.split(/(主文(?:件|献)?|正文|主论文|补充材料|附件|supplements?|main paper)(?:\s*[：:]\s*|\s+|(?=\u0000))/iu)
    const unlabelled = fromTokens(segments[0])
    if (segments.length === 1) {
      if (unlabelled.some(file => !/\.pdf$/iu.test(file)) || chunks.length > 1 && unlabelled.length !== 1) return {sourceMode: "ambiguous"}
      if (chunks.length === 1 && unlabelled.length === paths.length) return {}
      papers.push(...unlabelled.map(pdf => ({pdf, supplements: []})))
      continue
    }
    const primary = new Set(unlabelled), supplements = new Set()
    for (let i = 1; i < segments.length; i += 2) {
      const target = /^(?:补充材料|附件|supplement)/iu.test(segments[i]) ? supplements : primary
      for (const file of fromTokens(segments[i + 1])) target.add(file)
    }
    const [pdf] = primary
    if (primary.size !== 1 || !/\.pdf$/iu.test(pdf) || supplements.has(pdf)) return {sourceMode: "ambiguous"}
    papers.push({pdf, supplements: [...supplements]})
  }
  return {papers, sourceMode: papers.length === 1 ? "supplements" : "batch"}
}

// A follow-up refers only to filenames already delivered in this activation.
const supplementReply = /^(?:是)?同一篇(?:论文|文献)?[，,。]\s*(?:文件名)?(?:以|带)?\s*["“\x60]?([\p{L}\p{N}_.-]{1,80}?)["”\x60]?\s*(?:开头|前缀)?(?:的(?:文件)?)?\s*是补充材料[。.]?$/u

function groupSupplementPaths(binding, prefix, messageID) {
  if (binding.sourceMode === "supplements" || binding.batchMember || binding.runRoot || binding.intakeProfile
    || binding.runId && binding.runId !== binding.batchId || binding.sourcePaths?.length < 2) return
  const sources = binding.sourcePaths ?? []
  const supplements = sources.filter(file => path.win32.basename(file).startsWith(prefix))
  if (!supplements.length || sources.length !== supplements.length + 1) return
  const sourcePaths = [sources.find(file => !supplements.includes(file)), ...supplements]
  if (binding.batchId) binding.supplementGrouping = { sourcePaths, messageID }
  else Object.assign(binding, { sourceMode: "supplements", sourcePaths, sourceMessageID: messageID,
    papers: [{ pdf: sourcePaths[0], supplements: sourcePaths.slice(1) }] })
  if (!binding.batchId) delete binding.intakeScope
}

function activationBudgetReply(text) {
  const lines = text.split(/\r?\n/u)
  const budget = lines.pop()
  if (Buffer.byteLength(budget) > 4096 || !budgetReplyPattern.test(budget)) return undefined
  if (lines.some((line) => budgetReplyPattern.test(line.trim()) || /^[ \t]{0,3}(?:>|`{3,}|~{3,})/u.test(line))) return undefined
  const last = lines.findLast((line) => line.trim())
  return readingPaths(last).length || readingDirectoryInputs(last).length ? budget : undefined
}

export function readingIntent(prompt) {
  const clips = readingDirectoryInputs(prompt.text)
  const sourcePaths = [...new Set([...readingPaths(prompt.text), ...clips.filter(file => /\.(?:pdf|docx)$/iu.test(file))])]
  const sourceInputs = [...new Set([...sourcePaths, ...clips])]
  const batch = /^\s*(?:请\s*)?(?:用|使用)\s*APA\s*阅读批次\s+([A-Za-z0-9][A-Za-z0-9_-]{0,95})\s+第\s*([1-9]\d*)\s*篇\s*$/u.exec(prompt.text ?? "")
  const batchMember = batch && Number.isSafeInteger(Number(batch[2])) ? { batchId: batch[1], memberIndex: Number(batch[2]) } : undefined
  const selected = prompt.skills?.some(({ id }) => id === skillName)
  const request = /^\s*(?:请\s*)?(?:(?:用|使用)\s*APA\s*(?:分析|阅读|精读)|APA\s*(?:分析|阅读|精读)|use\s+APA\s+to\s+(?:analy[sz]e|read)\b)/iu
  const natural = request.test(prompt.text ?? "") && (sourceInputs.length > 0 || prompt.files?.length)
  const grouping = sourceGroups(prompt.text ?? "", sourcePaths)
  if (!grouping.sourceMode && sourcePaths.length > 1 && /补充材料|supplementary material/iu.test(
    sourcePaths.reduce((description, file) => description.replace(file, ""), prompt.text ?? ""))) grouping.sourceMode = "ambiguous"
  const ordered = grouping.papers?.length === 1 ? [grouping.papers[0].pdf, ...grouping.papers[0].supplements] : sourcePaths
  return { selected: Boolean(selected), natural: Boolean(natural || batchMember),
    sourcePaths: ordered, sourceInputs, ...grouping, batchMember }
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

const evidenceFingerprint = {type:"string",pattern:"^sha256:[a-f0-9]{64}$"}
const repairScopeInput = objectInput({
  event_id:{type:"string",minLength:1}, action_id:{type:"string",minLength:1},
  checkpoint_fingerprint:evidenceFingerprint, scope_fingerprint:evidenceFingerprint,
  review_receipt_fingerprint:evidenceFingerprint, issue_id:{type:"string",minLength:1}, requirement_id:{type:"string",minLength:1},
  targets:{type:"array",minItems:1,items:objectInput({
    kind:{type:"string",enum:["section"]}, id:{type:"string",minLength:1}, language:{type:"string",enum:["en","zh-CN"]},
    permission:{type:"string",enum:["read","write"]}, completion_condition:{type:"string",minLength:1},
    relation:objectInput({kind:{type:"string",enum:["shared-knowledge"]},knowledge_id:{type:"string",minLength:1},section_id:{type:"string",minLength:1}},
      ["kind","knowledge_id","section_id"]),
  },["kind","id","language","permission","relation"])},
},["event_id","action_id","checkpoint_fingerprint","scope_fingerprint","review_receipt_fingerprint","issue_id","requirement_id","targets"])

function inputType(value) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value
}

function inputProblem(schema, value, field = "input") {
  const actual_type = inputType(value)
  const problem = (expected, extra = {}) => ({ field, actual_type, expected, ...extra })
  if (schema.type && ![schema.type].flat().some(type => actual_type === type
    || type === "integer" && Number.isSafeInteger(value))) return problem(schema.type)
  if (schema.enum && !schema.enum.includes(value)) return problem("enum", { allowed: schema.enum })
  if (actual_type === "number" && (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum))
    return problem("number", { minimum: schema.minimum, maximum: schema.maximum })
  if (actual_type === "string" && (value.length < schema.minLength || value.length > schema.maxLength
    || schema.pattern && !new RegExp(schema.pattern, "u").test(value)))
    return problem("string", { min_length: schema.minLength, max_length: schema.maxLength, pattern: schema.pattern })
  if (actual_type === "array") {
    if (value.length < schema.minItems || value.length > schema.maxItems)
      return problem("array", { min_items: schema.minItems, max_items: schema.maxItems })
    if (schema.items) for (const [index, item] of value.entries()) {
      const invalid = inputProblem(schema.items, item, `${field}[${index}]`)
      if (invalid) return invalid
    }
  }
  if (actual_type === "object" && schema.properties) {
    const allowed = Object.keys(schema.properties)
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key))
      return {field: field + "." + key, actual_type: "missing", expected: schema.properties[key].type, allowed}
    for (const [key, item] of Object.entries(value)) {
      const child = field + "." + key.slice(0, 96)
      if (!Object.hasOwn(schema.properties, key)) {
        if (schema.additionalProperties === false) return { field: child, actual_type: inputType(item), expected: "declared field", allowed }
      } else {
        const invalid = inputProblem(schema.properties[key], item, child)
        if (invalid) return invalid
      }
    }
  }
}

const roleRequiredFields = {
  "read-page": ["source", "page"], "render-regions": ["source", "regions"],
  "submit-result-module": ["base_revision", "module_id", "content"],
  "read-diagnostic": ["diagnostic_id"], "resume-role": ["action_id"],
  "amend-repair-scope": ["amendment"],
}
const roleInputExamples = {
  "read-page": {operation:"read-page",source:"main",page:1,dpi:135},
  "render-regions": {operation:"render-regions",source:"main",regions:[{id:"panel",path:"panel.png",page:1,bbox:[10,10,100,100]}]},
  "describe-assignment": {operation:"describe-assignment"},
}

function registerStrictTool(editor, definition, operationRequired, rawArguments) {
  const { rejectInput, ...tool } = definition
  editor.add({ ...tool, async execute(args, context) {
    if (inputType(args)==="object") args = Object.fromEntries(Object.entries(args).filter(([,value])=>value!==undefined))
    const supplied = await rawArguments(definition.name,context) ?? args
    let invalid = inputProblem(definition.input, supplied)
    if (!invalid) {
      let fields = operationRequired[supplied.operation] ?? []
      if (supplied.operation === "assemble-results" && supplied.content !== undefined) fields = ["base_revision"]
      if (supplied.operation === "read-assignment" && supplied.target_id !== undefined)
        fields = ["review_receipt_fingerprint","issue_id","target_id","reason"]
      if (supplied.operation === "read-assignment" && supplied.material_id !== undefined)
        fields = ["material_id","reason"]
      const missing = fields.find(key => !Object.hasOwn(supplied,key))
      if (missing) invalid = {field: "input."+missing,actual_type:"missing",expected:definition.input.properties[missing]?.type}
      if (!invalid && supplied.operation === "read-assignment") {
        const selectors = ["path","section_id","target_id","material_id"].filter(key => Object.hasOwn(supplied,key))
        if (selectors.length > 1) invalid = {field:"input."+selectors.at(-1),actual_type:"conflicting selector",expected:"one of path, section_id, target_id, material_id"}
      }
    }
    if (invalid) {
      const operation = typeof supplied?.operation === "string" ? supplied.operation.slice(0,96) : undefined
      const diagnostic = {status:"rejected",code:"APA_TOOL_INPUT_INVALID",operation,...invalid,example:roleInputExamples[operation]}
      return rejectInput ? rejectInput(supplied,context,diagnostic) : textResult(diagnostic)
    }
    return definition.execute(args,context)
  } })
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
  // OpenCode can strip undeclared properties before invoking the registered tool. Match
  // the exact in-flight call documented by the host before validating its arguments.
  async function rawToolArguments(tool,context) {
    if (!context.id || !context.messageID) return undefined
    const response = await getMessages(context.sessionID).catch(()=>undefined)
    const messages = Array.isArray(response) ? response : response?.messages ?? response?.data?.messages ?? response?.data
    if (!Array.isArray(messages)) return undefined
    const message = messages.find(row=>row.id===context.messageID)
    return message?.content?.find(part=>part.type==="tool" && part.id===context.id && part.name===tool)?.state?.input
  }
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
  const preparseWake = createPreparseWake({ ctx, bridge, queue: controllerQueue, loadBinding,
    warn: (error) => console.warn("APA_PREPARSE_WAKE_RECONCILE", safeMessage(error)) })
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
      observePreparse: preparseWake.subscribe,
      stopObservingPreparse: preparseWake.drop,
      batchMemberSummary: async (id, runID) => {
        const member = await loadBinding(id)
        if (!member?.batchMemberAttachment || member.runId !== runID) return
        if (member.sourceConflict) return member.sourceConflict
        const scope = member.publicationScope?.scope
        const report = member.batchProposalSummary
        return {status: member.lastAction?.status ?? member.preparationStatus?.status ?? "prepared",
          ...(scope?.run_id === runID ? {review_fingerprint: scope.basis?.reading_review_fingerprint,
            candidate_fingerprint: scope.basis?.candidate_fingerprint} : {}),
          ...(member.publicationProposal && member.publicationProposal === report?.path ? {
            approval_status: member.publicationApproval ? "approved" : "awaiting_approval",
            proposal_sha256: report.proposal_sha256, hashes: report.hashes} : {})}
      },
      confirmBatchMember: async (id, selection, messageID) => controllerQueue(id, async () => {
        const stored = await loadBinding(id)
        if (stored?.kind !== "main" || stored.activationMessageID !== messageID) return
        const member = await hydrateAdmissions(stored)
        if (member.activationConfirmed && member.batchMember?.batchId === selection.batchId && member.batchMember?.memberIndex === selection.memberIndex)
          return bridge.invoke({operation: "resume", binding: member, host: hostFor(member)})
      }),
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

  function sourceSlotAvailable(binding) {
    return !binding.runRoot && !binding.batchPrepared && !binding.batchMember && !binding.intakeProfile && !binding.intakeRequest &&
      (!binding.sourcePaths?.length && (!binding.sourceInputs?.length || !binding.sourceDiscovery) ||
        binding.preparationStatus?.status === "path-required" && !binding.sourcePaths?.length ||
        binding.sourceDiscovery && !binding.sourceDiscovery.sources.length)
  }

  function setSourceInput(binding, proposed, messageID) {
    if (!sourceSlotAvailable(binding) || !proposed.sourceInputs?.length) return
    if (binding.sourceMessageID === messageID && binding.sourceInputs?.length) return
    if (binding.sourceMessageID && binding.sourceMessageID !== messageID) {
      binding.sourceApprovalAnchor = messageID
      binding.admittedMessages = (binding.admittedMessages ?? []).filter(row => !isSourceAuthorization(row.text))
    }
    Object.assign(binding, { sourceInputs: proposed.sourceInputs, sourcePaths: proposed.sourcePaths,
      sourceMode: proposed.sourceMode, papers: proposed.papers, sourceMessageID: messageID })
    for (const field of ["sourceDiscovery", "intakeScope", "sourcePreviews", "groupedHashes", "sourceConfirmation"])
      delete binding[field]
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
      setSourceInput(binding, proposed, admission.messageID)
      if (proposed.batchMember && binding.activationMessageID === admission.messageID && !binding.runId && !binding.batchMember)
        binding.batchMember = proposed.batchMember
      if (binding.activationConfirmed && binding.state === "preparing" &&
        (binding.sourceInputs?.length || binding.sourcePaths?.length || binding.batchMember))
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
      const prefix = afterActivation && !binding.runRoot && supplementReply.exec(text)?.[1]
      const grouping = afterActivation && !binding.runRoot && !binding.batchMember && binding.sourcePaths?.length
        ? readingIntent({text}) : undefined
      const sameSources = grouping?.papers?.length && binding.sourcePaths.every(file => grouping.sourcePaths.includes(file))
        && grouping.sourcePaths.every(file => binding.sourcePaths.includes(file))
      const clarification = sameSources ? grouping : undefined
      const recovered = index === activationIndex && binding.activationConfirmed && sourceSlotAvailable(binding)
        ? readingIntent({ text }) : undefined
      if (clarification || prefix || initialBudget || recovered?.sourceInputs?.length ||
        binding.pendingInput?.some(({ messageID }) => messageID === item.id) ||
        (afterActivation || binding.admissions?.some(({ messageID }) => messageID === item.id)) && isControlReply(text))
        return [{ item, text, afterActivation, initialBudget, prefix, clarification, recovered }]
      return []
    })
    if (!verified.length) return binding
    return updateBinding(binding.sessionID, (current) => {
      if (!current) return current
      for (const { item, text, afterActivation, initialBudget, prefix, clarification, recovered } of verified) {
        integrateAdmission(current, { messageID: item.id, ...(isControlReply(text) ? { text } : {}),
          ...(afterActivation ? { afterActivation } : {}), delivered: true })
        if (recovered) setSourceInput(current, recovered, item.id)
        const sourceIndex = history.findIndex(row => row.id === current.sourceMessageID)
        const replyIndex = history.findIndex(row => row.id === item.id)
        if (afterActivation && replyIndex > sourceIndex && sourceConfirmationPattern.test(text) && current.sourceDiscovery?.fingerprint &&
          !current.runRoot && !current.batchPrepared && !current.intakeProfile) {
          current.sourceConfirmation = { sessionID: current.sessionID, messageID: item.id, text,
            sourceFingerprint: current.sourceDiscovery.fingerprint }
        }
        if (clarification && current.activationConfirmed && current.sourceMessageID !== item.id && !current.intakeProfile) {
          delete current.sourcePreviews
          delete current.groupedHashes
          if (!current.batchPrepared) {
            delete current.intakeScope
            Object.assign(current, {papers: clarification.papers, sourceMode: clarification.sourceMode,
              sourcePaths: clarification.sourcePaths, sourceMessageID: item.id})
          }
          else if (current.activationMessageID === binding.activationMessageID && clarification.papers.length > 1
            && item.id === verified.findLast(entry => entry.clarification)?.item.id && current.regroupRequest?.messageID !== item.id) {
            const previous = current.regroupSelections && current.regroupRequest
              ? {previousPapers: current.regroupRequest.papers, previousSelections: current.regroupSelections} : {}
            current.regroupRequest = {papers: clarification.papers, messageID: item.id, ...previous}
            current.regroupSelections = null
          }
        }
        if (prefix && current.activationConfirmed && current.activationMessageID === binding.activationMessageID)
          groupSupplementPaths(current, prefix, item.id)
        if (initialBudget && current.activationConfirmed && current.activationMessageID === item.id) {
          current.admittedMessages = [{ messageID: item.id, text: initialBudget },
            ...(current.admittedMessages ?? []).filter(({ messageID }) => messageID !== item.id).slice(-39)]
        }
      }
      if (current.sourceApprovalAnchor) {
        const boundary = history.findIndex(row => row.id === current.sourceApprovalAnchor)
        current.admittedMessages = (current.admittedMessages ?? []).filter(row => !isSourceAuthorization(row.text) ||
          boundary >= 0 && history.findIndex(item => item.id === row.messageID) >= boundary)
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
      const control = !data.item.payload.files?.length && isControlReply(text)
      if (!binding.pendingInput?.some(({ messageID }) => messageID === data.inboxID) && !control) return
      await updateBinding(sessionID, (current) => current && integrateAdmission(current, {
        messageID: data.inboxID, sequence, ...(control ? { text } : {}),
      }))
    } else if (event.type === "session.inbox.delivered") {
      const current = await updateBinding(sessionID, (current) => {
        if (!current?.admissions?.some(({ messageID }) => messageID === data.inboxID)) return current
        return integrateAdmission(current, { messageID: data.inboxID, delivered: true })
      })
      if (current?.activationConfirmed && current.batchMember && !current.batchMemberAttachment && current.activationMessageID === data.inboxID)
        void hostFor(current).confirmBatchMember(sessionID, current.batchMember, data.inboxID)
          .catch((error) => console.warn("APA_BATCH_MEMBER_RECONCILE", safeMessage(error)))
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
      const continuationShown = data.metadata?.apaContinuationNotice
      await updateBinding(sessionID, (current) => {
        if (!current) return current
        if (event.type === "session.tool.success" && data.executed && current.skillCallID === data.id)
          current.activationSequence = sequence
        const continuation = current.pendingContinuationNotices?.find(({ toolCallID }) => toolCallID === data.id)
        if (continuation) {
          current.pendingContinuationNotices = current.pendingContinuationNotices.filter(({ toolCallID }) => toolCallID !== data.id)
          const active = current[continuation.field]
          if (event.type === "session.tool.success" && continuationShown?.reference === continuation.reference
            && continuation.runID === current.runId && active?.[continuation.key] === continuation.reference
            && active.boundary.opened_at === continuation.openedAt && active.boundary.notice_sequence === undefined) {
            active.boundary.notice_sequence = sequence
            active.boundary.notice_message_id = data.assistantMessageID
          }
        }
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
        if (sourceSlotAvailable(next) && (skill || intent.sourceInputs.length || intent.batchMember)) {
          next.pendingInput = appendRecent(next.pendingInput, { messageID: event.messageID, sourcePaths: intent.sourcePaths,
            sourceInputs: intent.sourceInputs, sourceMode: intent.sourceMode, papers: intent.papers, batchMember: intent.batchMember })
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
    const intent = readingIntent({text: lastUser && !lastUser.files?.length ? lastUser.text : ""})
    const { sourcePaths, sourceInputs, sourceMode, papers } = intent
    const binding = await updateBinding(event.sessionID, (current) => current ?? ({
      sessionID: event.sessionID, kind: "main", state: sourceInputs.length ? "restricted" : "preparing",
      sourcePaths, sourceInputs, sourceMode, papers, sourceMessageID: lastUser?.id,
      activationMessageID: sourceInputs.length && lastUser.id ? lastUser.id : event.messageID, activationConfirmed: true,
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
    if (binding.kind === "main" && !binding.batchMember)
      text += "先用 apa_status 核对来源身份和新读范围。按 next_offset 逐页 inspect-sources，再用 group-sources 提交全部分组。pending 时仅核对未决项，禁止按暂时通过的篇数分流。按 next_operation 执行，单篇用 prepare，多篇统一用 batch-prepare。缺少预算时一次询问全批每篇额度，不要求用户逐篇选择或排序。原会话统一解析，全批结束后为各篇分别新开独立会话。收到 await-parse 时可结束本次回复，等待解析完成事件。收到该事件时调用 apa_step 的 resume，沿返回动作继续。事件仅通知原任务完成。多篇全批核验后按 association 报告实际派发，claimed 表示已认领。max_calls 是六个科学角色之后的任务上限，max_total_calls 含科学调用。"
    if (binding.kind === "main" && binding.batchMember)
      text += "本篇沿用批次统筹会话确认的来源和已核验的解析结果。用 resume 认领并继续，按返回动作执行预检。明确需要预读原文时，用 inspect-sources 并传 explicit_preview: true。"
    if (binding.kind === "main") text += "阅读完成后，用 prepare-publication 查看精确清单，展示计数与两项哈希。如有待修轻微错误，逐项展示位置及影响（回执分页时用 read-response 读全），待用户看过后回复发布，再调用 approve。清单没有待修错误时，沿用本轮发布回复推进队列。"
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
    const state = await bridge.invoke({ operation: "status", binding, args: {}, host: hostFor(binding) })
    return { ...state,
      permissionStatus: binding.state, activationMessageID: binding.activationMessageID, trigger: binding.trigger,
      source_count: state.source_count ?? binding.sourceDiscovery?.source_count ?? binding.sourcePaths?.length ?? 0,
      ...(binding.papers && !binding.batchPrepared && state.paper_count === undefined ? { paper_count: binding.papers.length } : {}),
      ...(needsReconciliation ? { host_reconciliation: { reason: error.reason,
        ...(error.toolCallID ? { toolCallID: error.toolCallID } : {}) } } : {}) }
  }

  async function showStepNotice(result, binding, toolContext) {
    const noticeField = {
      "select-continuation-limit": ["continuationLimitRequest", "scope"],
      "authorize-continuation": ["continuationProposal", "proposal"],
    }[result?.kind]
    if (noticeField && toolContext.id) {
      const [field, key] = noticeField
      const active = binding[field]
      if (active?.[key]) {
        const notice = { toolCallID: toolContext.id, runID: binding.runId, field, key, reference: active[key],
          openedAt: active.boundary.opened_at }
        await updateBinding(binding.sessionID, latest => latest && ({
          ...latest, pendingContinuationNotices: [...(latest.pendingContinuationNotices ?? []).slice(-7), notice],
        }))
        return textResult(result, { apaContinuationNotice: notice })
      }
    }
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
    if (args.operation === "authorize-continuation" && Object.keys(args).some(key => key !== "operation"))
      throw new Error('APA_OPENCODE_CONTINUATION_ARGUMENTS_INVALID：批准登记只传 {"operation":"authorize-continuation"}。')
    if (args.operation === "inspect-continuation" && Object.keys(args).some(key => !["operation", "total_limit", "resume_verifier"].includes(key)))
      throw new Error('APA_OPENCODE_CONTINUATION_ARGUMENTS_INVALID：续接检查只接收 operation、total_limit 和 resume_verifier。')
    return controllerQueue(toolContext.sessionID, async () => {
      const initial = await bindingFor(toolContext.sessionID)
      if (!initial || initial.kind !== "main" || !(await allowed(initial, { tool: stepTool })))
        throw new Error(`${restriction}：请在原 APA 阅读会话推进。`)
      const binding = await hydrateAdmissions(initial)
      if (!binding?.activationConfirmed) throw new Error("APA_ADMISSION_PENDING：阅读入口尚未成功投递。")
      const reply = binding.admissions?.findLast((item) => item.text === proceed && item.delivered)
      if (reply && !["inspect-rebind", "rebind", "inspect-action", "read-response", "inspect-repair-scope", "amend-repair-scope"].includes(args.operation)) await consumeMatchingReply(binding, reply.messageID)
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
      return showStepNotice(await bridge.boundResponse(current, result), current, toolContext)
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
      name: statusTool, input: objectInput({ plugin_evidence: { type: "boolean" } }), options: { codemode: false },
      description: "查看当前 OpenCode 会话及本篇状态。plugin_evidence 为 true 时查看插件加载实例和磁盘指纹。",
      execute: async (args, toolContext) => {
        if (args?.plugin_evidence === true) return textResult(getPluginInstanceEvidence())
        const current = await loadBinding(toolContext.sessionID)
        if (current?.publicationWait) return textResult({ run_id: current.runId, status: current.lastAction?.status,
          permissionStatus: current.state, publication: current.publicationWait })
        return controllerQueue(toolContext.sessionID, async () => {
          const result = await statusFor(toolContext.sessionID)
          const binding = result.pause ? await loadBinding(toolContext.sessionID) : undefined
          return binding ? showStepNotice(result, binding, toolContext) : textResult(result)
        })
      },
    })
    registerStrictTool(editor,{
      name: stepTool,
      input: objectInput({ operation: { type: "string", enum: operations },
        source_groups: { type: "array", description: "group-sources 按编号提交全部主文及补件。同一附件可按依据关联多篇。identity 填共同题名或 DOI。补件直接从图表或方法开始时填主文完整题名，由工具核对成对文件名与补件标识。",
          items: objectInput({ main: { type: "integer", minimum: 1 }, supplements: { type: "array", items: { type: "integer", minimum: 1 } },
            identity: { type: "string", minLength: 1 }, doi: { type: "string" }, title: { type: "string" },
            paperId: { type: "string", pattern: "^pap_[a-f0-9]{32}$" } }, ["main", "supplements"]) },
        exclude_sources: { type: "array", items: { type: "integer", minimum: 1 }, description: "已由用户明确排除的来源编号。" },
        defer_unassigned: { type: "boolean", description: "用户确认只处理已确定论文时，将其他编号留为待决定。" },
        member_index: { type: "integer", minimum: 1 },
        explicit_preview: { type: "boolean", description: "已分组成员明确需要查看本篇原文首页时，随 inspect-sources 传 true。" },
        page: { type: "integer", minimum: 1, description: "inspect-sources 可指定原文身份所在 PDF 物理页，默认第一页。" },
        total_limit: { type: "integer", minimum: 1, description: "inspect-continuation 核对与用户在原会话实际选择一致的总上限" },
        resume_verifier: { type: "boolean", description: "inspect-continuation 在需原 Verifier 补注范围时核对续接预算" },
        action_id: { type: "string", maxLength: 512, description: "inspect-action 使用返回的待派发动作 ID" },
        amendment: repairScopeInput,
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
      description: "按 APA 阅读待办执行操作。收到解析完成事件时在原会话用 resume 推进。解析中可结束回复等待唤醒。查询进度用 apa_status。用户批准重绑后用 rebind 核验，再 resume。已有运行须回原会话。",
      execute: stepFor,
    }, {"group-sources":["source_groups"],"annotate-review-scope":["annotations"],"amend-repair-scope":["amendment"],"read-response":["response_id"]}, rawToolArguments)
    registerStrictTool(editor,{
      name: roleTool,
      input: objectInput({ operation: { type: "string", enum: roleOperations, description: "先调用 describe-assignment。按该任务的路径、ID 和版本提交。check-output 运行正式稿预检。" },
        source: { type: "string", description: "read-page、render-regions 必填。使用 describe-assignment 的来源 ID。" },
        page: { type: "integer", minimum: 1, description: "read-page 必填。原 PDF 物理页码，从 1 起。" },
        bbox: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" }, description: "选填。四个 PDF 点坐标 [x0,y0,x1,y1]。提供 bbox 时裁剪，省略时读取整页。" },
        dpi: { type: "integer", minimum: 72, maximum: 600, description: "选填。整页默认 135 DPI，区域读取默认 300 DPI。单图最多 8,000,000 像素。" },
        base_revision: { type: "integer", minimum: 0, description: "submit-result-module、带 content 的 assemble-results 使用最近回执的 revision。" },
        module_id: { type: "string", description: "submit-result-module 必填，与 content 内的 id 一致。" },
        base_fingerprint: { type: "string", description: "submit-output 的修订版本，取 revision_base 或最新 result_fingerprint。" },
        completion_fingerprint: { type: "string", pattern: "^sha256:[a-f0-9]{64}$", description: "仅在 Editor 草稿冲突时，核对草稿后用 submit-output 同时传 base_fingerprint 和当前 completion_fingerprint，单独登记该草稿。" },
        fragment: objectInput({ collection: { type: "string", enum: ["sections", "knowledge_content", "presentation_text"] },
          id: { type: "string" }, value: {} }, ["collection", "id", "value"]),
        field_updates: { type: "array", minItems: 1, items: objectInput({
          path: { type: "array", minItems: 1, items: { type: ["string", "integer"] } }, value: {},
        }, ["path", "value"]) },
        regions: { type: "array", minItems: 1, maxItems: 30, items: objectInput({
          id: { type: "string" }, path: { type: "string", description: "输出 PNG 文件名" },
          page: { type: "integer", minimum: 1 }, bbox: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" }, description: "PDF 点坐标 [x0,y0,x1,y1]" },
          dpi: { type: "integer", minimum: 72, maximum: 600 }, rotation: { type: "integer", enum: [0, 90, 180, 270] },
        }, ["id", "path", "page", "bbox"]) }, action_id: { type: "string" },
        feedback: { type: "string", maxLength: 1600, description: "resume-role 时传给原角色的具体修订说明" },
        path: { type: "string", description: "文件必须在本任务已登记的读写路径内。read-assignment 的 path、section_id、target_id、material_id 四选一。" },
        content: { type: "string", description: "JSON 产物传序列化的 JSON 字符串；submit-output 的 content、section_updates、field_updates、fragment 互斥。" },
        offset: { type: "integer", minimum: 1 },
        material_offset: { type: "integer", minimum: 1 },
        checklist_offset: { type: "integer", minimum: 1 },
        material_id: { type: "string" },
        content_fingerprint: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
        query: { type: "string" },
        knowledge_id: { type: "string" },
        amendment: repairScopeInput,
        application_path: { type: "string" },
        application_sha256: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
        registered_path: { type: "string" },
        sha256: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
        section_id: { type: "string", description: "定点修订时，供 read-assignment 读取冻结基线的小节 ID" },
        review_receipt_fingerprint: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
        diagnostic_id: { type: "string", pattern: "^sha256:[a-f0-9]{64}$", description: "read-diagnostic 使用拒绝回执给出的诊断 ID。" },
        issue_id: { type: "string" }, target_id: { type: "string" },
        reason: { type: "string", minLength: 1, maxLength: 512, description: "按意见补读时说明当前判断需要何种补充语境。" },
        repair_declarations: { type: "array", minItems: 1, items: objectInput({
          review_receipt_fingerprint: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
          issue_id: { type: "string" }, requirement_id: { type: "string" },
          before_location: { type: "string" }, after_location: { type: "string" }, evidence_location: { type: "string" },
          status: { type: "string", enum: ["addressed", "limited"] }, limitation: { type: "string" },
        }, ["review_receipt_fingerprint", "issue_id", "requirement_id", "status"]) },
        section_updates: { type: "array", minItems: 1, description: "submit-output 的定点修订，可保留基线的其他内容",
          items: objectInput({ section_id: { type: "string" }, heading: { type: "string" },
            paragraphs: { type: "array", minItems: 1, items: { type: "string" } },
            gap_ids: { type: "array", items: { type: "string" } } }, ["section_id"]) },
        column: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 2000 } }, ["operation"]),
      options: { codemode: false },
      description: '先用 {"operation":"describe-assignment"} 查询参数和可用 ID。整页示例 {"operation":"read-page","source":"main","page":1,"dpi":135}。定点读取示例 {"operation":"read-assignment","section_id":"results"}。内容字段只能提交一种修改。用 check-output 核对就绪状态，主会话用 collect 接收。',
      rejectInput: async (args,context,diagnostic) => {
        const binding = await bindingFor(context.sessionID)
        return binding?.kind === "child" ? roles.rejectToolInput(binding,args,context,diagnostic) : textResult(diagnostic)
      },
      execute: async (args, toolContext) => {
        const binding = await bindingFor(toolContext.sessionID)
        if (!binding || !await allowed(binding, { tool: roleTool })) throw new Error(restriction)
        const invoke = () => roles.operate({ binding, operation: args.operation, args, context: toolContext })
        return binding.kind === "main" ? controllerQueue(binding.sessionID, invoke) : invoke()
      },
    }, roleRequiredFields, rawToolArguments)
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
    } finally {
      preparseWake.signal(sessionID)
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
    preparseWake.close()
    await monitor
  }
}
