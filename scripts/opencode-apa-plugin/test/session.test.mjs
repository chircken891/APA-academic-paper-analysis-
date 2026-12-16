import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { EventEmitter, on } from "node:events"
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { createRoles } from "../roles.mjs"
import { hostFixture } from "./host-fixture.mjs"
import { pauseReplyAfterNotice, readingIntent, readingPaths, setupReadingPermissions } from "../session.mjs"

const source = String.raw`X:\合成测试库\Clippings\含 空格.pdf`
const secondSource = String.raw`E:\原文\另一篇.pdf`
const budget = "授权本篇阅读 10 次任务，总调用 14 次"
const intent = `用 APA 阅读 "${source}"`
const skillName = "academic-paper-analysis"

async function sourceCoreFixture(t, directory) {
  const cli = new URL("../../../scripts/v3/reading-intake-sources-cli.mjs", import.meta.url)
  try { await access(cli) } catch (error) {
    if (error.code === "ENOENT") {
      t.skip("Requires the APA checkout source CLI")
      return false
    }
    throw error
  }
  const code = path.join(directory, "scripts", "v3")
  await mkdir(code, { recursive: true })
  await writeFile(path.join(code, "reading-intake-sources-cli.mjs"), "await import(" + JSON.stringify(cli.href) + ")")
  await writeFile(path.join(code, "reading-intake-cli.mjs"), "throw new Error('This fixture may only inspect sources')")
  await mkdir(path.join(directory, "Clippings"))
  return true
}

test("续接通知投递序号经过插件重载后仍能核验被压缩的原会话回复", async t => {
  const host = await hostFixture(t)
  const sessionID = "ses_continuation_durable"
  const directory = host.context.location.directory
  const cli = path.join(directory,"scripts","v3")
  const runId = "run-durable"
  const runRoot = path.join(directory,"runs",runId)
  const events = new EventEmitter()
  host.context.event.subscribe = async function* ({signal}) {
    try { for await (const [message] of on(events,"handled",{signal})) yield message }
    catch (error) { if (error.name !== "AbortError") throw error }
  }
  await host.restart()
  host.addSession(sessionID)
  await host.prompt(sessionID,"msg_read",{text:`用 APA 阅读 "${path.join(directory,"Clippings","paper.pdf")}"`})
  const [storageKey] = host.storage.keys()
  host.storage.set(storageKey,{...host.storage.get(storageKey),state:"restricted",activationConfirmed:true,
    activationSequence:1,runId,runRoot})
  await mkdir(cli,{recursive:true})
  await mkdir(runRoot,{recursive:true})
  await mkdir(path.join(directory,"config"),{recursive:true})
  await writeFile(path.join(directory,"config","apa.local.json"),"{}")
  const report = {status:"completed_with_limits",can_continue:true,checkpoint_fingerprint:"sha256:"+"a".repeat(64),
    issue_ids:["issue-1"],remaining_task_keys:["review"],required_additional_calls:0,includes_local_review:true,
    max_additional_review_rounds:1}
  const ledger = path.join(cli,"approvals.jsonl")
  await writeFile(path.join(cli,"reading-session-cli.mjs"),`
    import { appendFile } from 'node:fs/promises';
    import { readFileSync } from 'node:fs';
    if (process.argv[2] === 'inspect-continuation') console.log(JSON.stringify(${JSON.stringify(report)}));
    else {
      const {authorization} = JSON.parse(readFileSync(0,'utf8'));
      await appendFile(${JSON.stringify(ledger)},JSON.stringify(authorization)+'\\n');
      console.log(JSON.stringify({status:'authorized',authorization_id:authorization.authorization_id}));
    }`)
  const current = () => host.storage.get(storageKey)
  const record = (type, seq, data) => events.emit("handled",{type,durable:{aggregateID:sessionID,seq},data:{sessionID,...data}})
  const until = async matches => {
    for (let i=0;i<100;i++) {
      if (matches(current())) return
      await wait(5)
    }
    assert.fail("Durable host event was not recorded in the fixture binding")
  }
  const step = (operation,id) => host.toolDefinitions.get("apa_step").execute({operation},{sessionID,id})
  host.histories.set(sessionID,[{type:"user",id:"msg_read",text:"Activate fixture"}])
  const first = await step("inspect-continuation","tool-proposal")
  const proposal = JSON.parse(first.content)
  assert.equal(first.metadata.apaContinuationNotice.reference,proposal.proposal)
  record("session.inbox.enqueued",4,{inboxID:"old",item:{type:"user",payload:{text:proposal.approval_reply}}})
  record("session.inbox.delivered",5,{inboxID:"old"})
  record("session.tool.success",6,{id:"tool-proposal",assistantMessageID:"notice-message",executed:true,metadata:first.metadata})
  await until(binding => binding.continuationProposal.boundary.notice_sequence === 6)
  host.histories.set(sessionID,[{id:"summary",type:"synthetic",text:proposal.approval_reply}])
  await assert.rejects(step("authorize-continuation","too-old"),/CONTINUATION_APPROVAL_REQUIRED/)
  record("session.inbox.enqueued",7,{inboxID:"approval",item:{type:"user",payload:{text:proposal.approval_reply}}})
  record("session.inbox.delivered",8,{inboxID:"approval"})
  await until(binding => binding.admissions?.some(row => row.delivered && row.messageID === "approval"))
  await host.restart()
  assert.equal(JSON.parse((await step("inspect-continuation","reread")).content).proposal,proposal.proposal)
  assert.equal(current().continuationProposal.boundary.notice_sequence,6)
  const result = JSON.parse((await step("authorize-continuation","authorize")).content)
  assert.equal(result.status,"authorized")
  assert.deepEqual(JSON.parse((await step("authorize-continuation","again")).content),result)
  assert.equal((await readFile(ledger,"utf8")).trim().split("\n").length,1)
})

test("单篇批准属于原主会话的真实用户消息", async (t) => {
  const host = await hostFixture(t)
  const sessionID = "ses_publish"
  const sourcePath = path.join(host.context.location.directory, "Clippings", "paper.pdf")
  const text = `用 APA 阅读 "${sourcePath}"`
  host.addSession(sessionID)
  await host.prompt(sessionID, "msg_read", { text, skills: [{ id: skillName }] })
  host.histories.set(sessionID, [
    { type: "user", id: "msg_read", text },
    { type: "assistant", id: "fake_approval", text: "发布" },
  ])
  const tool = host.toolDefinitions.get("apa_step")
  assert.ok(tool.input.properties.operation.enum.includes("approve"))
  await assert.rejects(tool.execute({ operation: "approve" }, { sessionID }), /APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED/u)
})

test("明确阅读请求识别带盘符、中文、空格和引号的本地路径", () => {
  assert.deepEqual(readingPaths(`请用 APA 分析 “${source}”、${secondSource}`), [source, secondSource])
  assert.deepEqual(readingPaths("用 APA 分析 https://example.invalid/article.pdf"), [])
  assert.equal(readingIntent({ text: "请说明 APA 阅读的配置" }).natural, false)
  assert.equal(readingIntent({ text: intent }).natural, true)
  assert.equal(readingIntent({ text: "这里讨论 APA 阅读方法", skills: [{ id: skillName }] }).selected, true)
})

test("带标签的多篇输入保留先行附件、DOCX 和跨篇共享归属", () => {
  const shared = String.raw`D:\Clippings\supp.docx`
  const input = `用 APA 阅读
第一篇
补充材料：“${shared}”
主文：“${source}”
第二篇
主文：“${secondSource}”
补充材料：“${shared}”、“${shared}”`
  assert.deepEqual(readingIntent({text: input}).papers, [
    {pdf: source, supplements: [shared]}, {pdf: secondSource, supplements: [shared]},
  ])
})

test("未分组的原始路径须先看首页，跨重载后仅接受与首页一致的归属", async t => {
  const h = await hostFixture(t)
  const root = await realpath(h.context.location.directory)
  if (!await sourceCoreFixture(t, root)) return
  const id = "ses_inspect_sources"
  const attachment = path.join(root, "Clippings", "one.pdf")
  const primary = path.join(root, "Clippings", "two.pdf")
  await writeFile(attachment, "fixture supplement")
  await writeFile(primary, "fixture primary")
  const text = `用 APA 阅读 "${attachment}" "${primary}"`
  h.addSession(id)
  await h.prompt(id, "first", {text})
  h.histories.set(id, [{type: "user", id: "first", text}])
  const step = async args => JSON.parse((await h.toolDefinitions.get("apa_step").execute(args, {sessionID: id})).content)
  const status = async () => JSON.parse((await h.toolDefinitions.get("apa_status").execute({}, {sessionID: id})).content)
  assert.equal((await status()).next_operation, "inspect-sources")
  assert.equal((await step({operation: "batch-prepare"})).status, "inspect-sources")
  const [key] = h.storage.keys()
  const current = h.storage.get(key)
  assert.equal(current.batchId, undefined)
  const identity = "Research on urban air quality"
  const hash = async file => "sha256:" + createHash("sha256").update(await readFile(file)).digest("hex")
  h.storage.set(key, {...current, sourcePreviews: {
    1: {path: attachment, header: "Supplementary Information " + identity, sha256: await hash(attachment)},
    2: {path: primary, header: "Article " + identity, sha256: await hash(primary)},
  }})
  await h.restart()
  const groups = source_groups => step({operation: "group-sources", source_groups})
  assert.equal((await groups([{main: 1, supplements: [2], identity}])).status, "await-source-grouping")
  assert.equal((await groups([{main: 2, supplements: [1], identity}])).next_operation, "prepare")
  assert.equal((await status()).paper_count, 1)
  assert.deepEqual(h.storage.get(key).sourcePaths, [primary, attachment])
  assert.equal(h.storage.get(key).sourcePreviews, undefined)
})

test("已送达的目录从空来源状态恢复，保留原激活消息", async t => {
  const h = await hostFixture(t)
  const root = await realpath(h.context.location.directory)
  if (!await sourceCoreFixture(t, root)) return
  const folder = path.join(root, "Clippings", "多份 文件")
  await mkdir(folder)
  await writeFile(path.join(folder, "first.PDF"), "one fixture source")
  await writeFile(path.join(folder, "second.pdf"), "another fixture source")
  await writeFile(path.join(folder, "notes.txt"), "other file")
  const text = '用 APA 阅读 "Clippings/多份 文件"'
  assert.deepEqual(readingIntent({text}).sourceInputs, ["Clippings/多份 文件"])
  const sessionID = "ses_empty_path"
  h.addSession(sessionID)
  const event = await h.prompt(sessionID, "delivered-input", { text })
  assert.equal(event.metadata.apaReadingPermissions.activationMessageID, "delivered-input")
  h.histories.set(sessionID, [{id: "delivered-input", type: "user", text}])
  const statusTool = h.toolDefinitions.get("apa_status")
  const stepTool = h.toolDefinitions.get("apa_step")
  await statusTool.execute({}, {sessionID})
  const [key] = h.storage.keys()
  h.storage.set(key, {...h.storage.get(key), sourcePaths: [], sourceInputs: undefined, runId: "old-empty",
    preparationStatus: { status: "path-required" }})
  const result = JSON.parse((await stepTool.execute({operation: "prepare"}, {sessionID})).content)
  assert.equal(result.status, "inspect-sources", JSON.stringify(result))
  const restored = h.storage.get(key)
  assert.equal(restored.activationMessageID, "delivered-input")
  assert.equal(restored.runId, undefined)
  assert.equal(restored.sourceDiscovery.source_count, 2)
})

test("已送达的多组澄清保留原批次并登记新归属", async t => {
  const h = await hostFixture(t)
  const id = "ses_regroup"
  const shared = String.raw`D:\Clippings\shared.pdf`
  const initial = `用 APA 阅读 "${source}" "${secondSource}" "${shared}"`
  h.addSession(id)
  await h.prompt(id, "first", {text: initial})
  h.histories.set(id, [{type: "user", id: "first", text: initial}])
  const status = () => h.toolDefinitions.get("apa_status").execute({}, {sessionID: id})
  await status()
  const [key] = h.storage.keys()
  h.storage.set(key, {...h.storage.get(key), batchId: "old", runId: "old", batchPrepared: true})
  const text = `第一篇主文 "${source}"；第二篇补充材料 "${shared}"，主文 "${secondSource}"`
  h.histories.get(id).push({type: "assistant", id: "guess", text})
  await status()
  assert.equal(h.storage.get(key).regroupRequest, undefined)
  h.histories.get(id).push({type: "user", id: "accepted", text})
  await status()
  assert.deepEqual(h.storage.get(key).regroupRequest, {messageID: "accepted", papers: [
    {pdf: source, supplements: []}, {pdf: secondSource, supplements: [shared]},
  ]})
  assert.equal(h.storage.get(key).batchId, "old")
})

test("原会话重载后按用户确认的文件名前缀将补充材料归入主文", async (t) => {
  const h = await hostFixture(t)
  const sessionID = "ses_supplement"
  h.addSession(sessionID)
  const supplement = String.raw`D:\Clippings\S-Li_1.pdf`
  const main = String.raw`D:\Clippings\Li.pdf`
  const text = `用 APA 阅读 "${supplement}" "${main}"`
  const activation = { type: "user", id: "activate", text }
  const clarification = { type: "user", id: "clarify", text: "同一篇，S-是补充材料" }
  await h.prompt(sessionID, activation.id, { text })
  const status = () => h.toolDefinitions.get("apa_status").execute({}, { sessionID })
  const binding = () => [...h.storage.values()][0]
  h.histories.set(sessionID, [activation, { ...clarification, type: "assistant" }])
  await status()
  assert.equal(binding().sourceMode, undefined)
  const [key] = h.storage.keys()
  const original = binding()
  await h.restart()
  h.histories.set(sessionID, [activation, clarification])
  await status()
  assert.equal(binding().sourceMode, "supplements")
  assert.deepEqual(binding().sourcePaths, [main, supplement])
  assert.equal(binding().admittedMessages?.length ?? 0, 0)

  h.storage.set(key, { ...original, runId: "old-batch", batchId: "old-batch", batchPrepared: true })
  await status()
  assert.deepEqual(binding().sourcePaths, [supplement, main])
  assert.deepEqual(binding().supplementGrouping, { sourcePaths: [main, supplement], messageID: clarification.id })
  assert.equal(binding().runId, "old-batch")

  h.storage.set(key, { ...original, sourcePaths: [...original.sourcePaths, secondSource] })
  await status()
  assert.equal(binding().sourceMode, undefined)
})

test("继续必须属于当前暂停、实际入列且在提醒序号之后", () => {
  const sessionID = "ses_selected"
  const current = { run_id: "run_a", pause_id: "pause_a", boundary_id: "after_review", host_session_id: sessionID }
  const confirmed = { messageID: "msg_continue", text: "继续", sequence: 24, delivered: true }
  const binding = { sessionID, pauseNotice: { runID: "run_a", pauseID: "pause_a", boundaryID: "after_review", sequence: 22 },
    admissions: [confirmed] }
  assert.deepEqual(pauseReplyAfterNotice(binding, current, confirmed.messageID), {
    messageID: confirmed.messageID, sessionID, text: "继续", pauseID: "pause_a",
  })
  assert.equal(pauseReplyAfterNotice(binding, { ...current, pause_id: "pause_b" }, confirmed.messageID), null)
  assert.equal(pauseReplyAfterNotice(binding, { ...current, host_session_id: "ses_other" }, confirmed.messageID), null)
  for (const changed of [{ sequence: 22 }, { sequence: 21 }, { sequence: undefined }, { delivered: false }, { text: "继续阅读" }])
    assert.equal(pauseReplyAfterNotice({ ...binding, admissions: [{ ...confirmed, ...changed }] }, current, confirmed.messageID), null)
})


test("普通会话保留工具，已绑定会话过滤工具并保留原有拒绝", async (t) => {
  const host = await hostFixture(t)
  host.addSession("ses_settings")
  host.addSession("ses_selected")
  const settings = await host.prompt("ses_settings", "msg_settings", { text: "如何配置 APA 阅读？" })
  assert.equal(settings.metadata, undefined)
  await host.tool("ses_settings", "read", { path: source })
  const selected = await host.prompt("ses_selected", "msg_activate", { text: intent, skills: [{ id: skillName }] })
  assert.equal(selected.metadata.apaReadingPermissions.status, "preparing")
  for (const name of ["read", "write", "glob", "bash", "execute", "mcp_lookup"]) {
    await assert.rejects(host.tool("ses_selected", name), /APA_READING_RESTRICTED/u)
    const permission = { sessionID: "ses_selected", action: name, effect: "allow" }
    await host.context.evaluate(permission)
    assert.equal(permission.effect, "deny")
  }
  const deny = { sessionID: "ses_selected", action: "apa_status", effect: "deny", message: "configured" }
  await host.context.evaluate(deny)
  assert.deepEqual(deny, { sessionID: "ses_selected", action: "apa_status", effect: "deny", message: "configured" })
  assert.equal(host.toolDefinitions.get("apa_status").options.codemode, false)
})

test("工具执行入口拒绝额外顶层字段、缺参、额外嵌套字段及错误类型", async t => {
  const host = await hostFixture(t)
  host.addSession("ses_shape")
  await host.prompt("ses_shape","msg_activate",{text:intent,skills:[{id:skillName}]})
  const call = async (name,args) => JSON.parse((await host.toolDefinitions.get(name).execute(args,{sessionID:"ses_shape"})).content)
  const role = args => call("apa_reading_role",args)
  const input = await role({operation:"describe-assignment",unknown:true})
  assert.equal(input.code,"APA_TOOL_INPUT_INVALID")
  assert.equal(input.field,"input.unknown")
  assert.deepEqual(input.example,{operation:"describe-assignment"})
  const missing = await role({operation:"read-page",source:"main",dpi:144})
  assert.equal(missing.field,"input.page")
  assert.equal(missing.actual_type,"missing")
  const region = {id:"panel",path:"panel.png",page:1,bbox:[0,0,100,100],filename:"extra.png"}
  const nested = await role({operation:"render-regions",source:"main",regions:[region]})
  assert.equal(nested.field,"input.regions[0].filename")
  assert.ok(nested.allowed.includes("path"))
  const type = await role({operation:"read-page",source:"main",page:"1"})
  assert.equal(type.field,"input.page")
  assert.equal(type.actual_type,"string")
  assert.equal((await call("apa_step",{operation:"next",unknown:true})).field,"input.unknown")
  await assert.rejects(call("apa_step",{operation:"authorize-continuation",total_limit:10}),/APA_OPENCODE_CONTINUATION_ARGUMENTS_INVALID/u)
})

test("状态区分只读预检、实际阻塞和仍待核对的角色回执", async (t) => {
  const h = await hostFixture(t)
  const sessionID = "ses_status"
  const root = h.context.location.directory
  const runId = "reading-status"
  const runRoot = path.join(root, "runs", runId)
  const cliDir = path.join(root, "scripts", "v3")
  await mkdir(path.join(runRoot, "control"), { recursive: true })
  await mkdir(cliDir, { recursive: true })
  await writeFile(path.join(runRoot, "control", "science-state.json"), "{}")
  await writeFile(path.join(cliDir, "reading-session-cli.mjs"),
    `console.log(JSON.stringify({ pause: null, blocker: { action: "provide-input", kind: "runtime-evidence" } }));`)
  h.addSession(sessionID)
  await h.prompt(sessionID, "activation", { text: intent, skills: [{ id: skillName }] })
  const [key, activated] = [...h.storage][0]
  const terminal = { action: "complete", status: "completed_with_limits", publishable: false }
  const base = { ...activated, runId, runRoot, lastAction: terminal }
  const error = { reason: "APA_OPENCODE_CLI_FAILED" }
  const status = async (change) => {
    h.storage.set(key, { ...base, ...change })
    return JSON.parse((await h.toolDefinitions.get("apa_status").execute({}, { sessionID })).content)
  }
  const terminalStatus = await status({ hostReconciliation: error })
  assert.equal(terminalStatus.action, terminal.action)
  assert.equal(terminalStatus.blocker, undefined)
  assert.equal(terminalStatus.host_reconciliation, undefined)

  const action = { action_id: "origin" }
  const reconciliation = { ...error, toolCallID: "call_origin" }
  const roleDispatch = { action, toolID: reconciliation.toolCallID }
  assert.deepEqual((await status({ hostReconciliation: reconciliation, roleDispatches: [roleDispatch] })).host_reconciliation,
    reconciliation)
  assert.equal((await status({ hostReconciliation: reconciliation,
    roleDispatches: [{ ...roleDispatch, received: true }] })).host_reconciliation, undefined)
  const collectionReconciliation = { ...error, actionIDs: [action.action_id] }
  assert.deepEqual((await status({ hostReconciliation: collectionReconciliation,
    roleDispatches: [{ ...roleDispatch, received: true }] })).host_reconciliation, error)
  assert.equal((await status({ hostReconciliation: collectionReconciliation,
    roleDispatches: [{ ...roleDispatch, received: true, rejected: true }] })).host_reconciliation, undefined)
  const runtimeBlocker = { action: "provide-input", kind: "runtime-evidence", code: "READING_PREFLIGHT_REQUIRED" }
  assert.deepEqual((await status({ lastAction: runtimeBlocker })).blocker, runtimeBlocker)
})

test("普通会话从状态工具取得插件实例证据", async t => {
  const h = await hostFixture(t)
  const sessionID = "ses_package_evidence"
  h.addSession(sessionID)
  const status = h.toolDefinitions.get("apa_status")
  const original = JSON.parse((await status.execute({}, {sessionID})).content)
  assert.equal(original.status,"ordinary")
  const first = await status.execute({plugin_evidence:true}, {sessionID})
  const second = JSON.parse((await status.execute({plugin_evidence:true}, {sessionID})).content)
  const evidence = JSON.parse(first.content)
  assert.ok(Buffer.byteLength(first.content)<=8192)
  assert.equal(evidence.instance_id,second.instance_id)
  assert.equal(evidence.release.revision_profile,"reading-revision-1.4")
  assert.equal(evidence.modules.find(row=>row.path==="index.ts").loaded_bytes,"unknown")
  assert.equal(h.storage.size,0)
})

test("已绑定的角色可查阅指定路径并完整翻阅宿主会截断的长行", async (t) => {
  const host = await hostFixture(t)
  const directory = host.context.location.directory
  const parentID = "ses_pagination"
  const childID = "ses_pagination_child"
  host.addSession(parentID)
  host.addSession(childID, { parentID, agent: "an_agent" })
  await host.prompt(parentID, "activation", { text: intent })
  const [parentKey] = host.storage.keys()
  const childKey = parentKey.replace(parentID, childID)
  const runRoot = path.join(directory, "frozen-run")
  const codeRoot = path.join(directory, "frozen-code")
  const instruction = path.join(runRoot, "methods.txt")
  const nativePath = path.join(runRoot, "native", "methods.json")
  const reference = path.join(codeRoot, "docs", "apa-v3", "current-contracts.md")
  const longLine = '长行🔬"\\'.repeat(11000)
  await mkdir(runRoot)
  await mkdir(path.dirname(reference), { recursive: true })
  await writeFile(instruction, ["开头", longLine, "尾部", ""].join("\r\n"))
  await writeFile(reference, "Frozen role rules")
  const scope = {
    role: "methods", task: { task_id: "methods" }, instruction, runRoot, codeRoot, nativePath,
    reads: [instruction, nativePath, reference], writes: [nativePath], referenceDocuments: [reference],
    sources: [{ id: "paper" }], readTrees: [], writeTrees: [],
  }
  const dispatch = { action: { action_id: "methods-action" }, childID }
  const parent = { ...host.storage.get(parentKey), runId: "frozen-run", roleDispatches: [dispatch] }
  host.storage.set(parentKey, parent)
  host.storage.set(childKey, { kind: "child", sessionID: childID, parentSessionID: parentID, agent: "an_agent",
    runId: parent.runId, actionID: dispatch.action.action_id, scope })
  host.context.permission.assert = async (event) => {
    await host.context.evaluate(event)
    assert.notEqual(event.effect, "deny")
  }
  const roleTool = host.toolDefinitions.get("apa_reading_role")
  const call = async (operation, args = {}) => JSON.parse((await roleTool.execute({ operation, ...args },
    { sessionID: childID, id: "role-tool", messageID: "msg-tool", agent: "an_agent" })).content)
  assert.ok(roleTool.input.properties.column)
  const task = await call("describe-assignment")
  assert.equal(task.instruction_path, instruction)
  assert.equal(task.output_path, nativePath)
  assert.deepEqual(task.writable_paths, [nativePath])
  assert.deepEqual(task.sources, [{ id: "paper" }])
  assert.ok(task.reference_documents.includes(reference))
  assert.ok(task.readable_paths.includes(reference))
  await host.tool(childID, "read", { path: reference })
  assert.equal((await call("read-assignment", { path: reference })).text, "Frozen role rules")
  await assert.rejects(host.tool(childID, "read", { path: path.dirname(reference) }), /describe-assignment/u)
  await assert.rejects(call("write-output", { path: reference, content: "false" }), /APA_ROLE_PATH_DENIED.*describe-assignment/u)

  let result = await call("read-assignment")
  let allText = ""
  let pages = 0
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16 * 1024)
    allText += result.text
    pages++
    if (result.next === null) break
    assert.ok(pages < 20)
    if (result.next_column === 1) allText += "\n"
    result = await call("read-assignment", { offset: result.next, column: result.next_column })
  }
  assert.ok(pages > 1)
  assert.equal(allText, ["开头", longLine, "尾部", ""].join("\n"))
  host.storage.set(parentKey, { ...parent, roleDispatches: [{ ...dispatch, accepted: true }] })
  await assert.rejects(call("describe-assignment"), /APA_ROLE_OPERATION_DENIED/u)
})

test("旧角色从本次冻结派发恢复可读清单，失败时沿用原授权并报告限制", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "apa-role-upgrade-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runRoot = path.join(directory, "frozen-run")
  const codeRoot = path.join(directory, "frozen-code")
  const candidateRoot = path.join(runRoot, "candidate")
  const registry = path.join(runRoot, "knowledge.json")
  const canvas = path.join(candidateRoot, "map.canvas")
  const pdf = path.join(directory, "source.pdf")
  await mkdir(candidateRoot, { recursive: true })
  await writeFile(registry, "{}")
  await writeFile(canvas, "{}")
  const digest = content => createHash("sha256").update(content).digest("hex")
  const source = { id: "paper", path: pdf, sha256: digest("synthetic"), byte_length: 9 }
  const parentID = "ses_original"
  const parent = { kind: "main", sessionID: parentID, runId: "original-run", runRoot, roleDispatches: [] }
  const bindings = new Map([[parentID, parent]])
  const descriptors = new Map()
  const attempts = new Map()

  async function childFor(role, payload, suffix = "") {
    const taskID = role + suffix
    const sessionID = "ses_" + taskID
    const task = { task_id: taskID, role, native_path: "native/" + taskID + ".json" }
    const instruction = path.join(runRoot, taskID + ".txt")
    const nativePath = path.join(runRoot, task.native_path)
    const contents = "Frozen assignment"
    await writeFile(instruction, contents)
    const input = { agent: "general", prompt: instruction, description: taskID }
    const action = { action: "dispatch", host_action: "subagent", action_id: taskID, run_id: parent.runId, arguments: input }
    const scope = { actionID: taskID, role, task, instruction, runRoot, codeRoot, nativePath, reads: [instruction, nativePath],
      writes: [nativePath], sources: [], readTrees: [], writeTrees: [] }
    const binding = { kind: "child", sessionID, parentSessionID: parentID, actionID: taskID, runId: parent.runId, agent: "general", scope }
    parent.roleDispatches.push({ action, scope, childID: sessionID, childPromptID: "original-prompt", input, received: true })
    descriptors.set(taskID, { action, assignment: task, runRoot, codeRoot, candidateRoot, payload,
      request: { instruction_file: { path: instruction, byte_length: Buffer.byteLength(contents), sha256: digest(contents) },
        packet: { host_action_scope: { output_path: nativePath } } },
    })
    bindings.set(sessionID, binding)
    return binding
  }

  const integration = await childFor("integration", { committed_knowledge_registry: { path: registry } })
  const verifier = await childFor("independent-verifier", {
    review_scope: "overall", handoff: { sources: [source] }, presentation: { generated_assets: [{ path: "map.canvas" }] },
  })
  const results = await childFor("results", { results_resources: {
    resources_root: "resources/results", native_manifest_path: "native/resources.json",
  } })
  const unavailable = await childFor("integration", { committed_knowledge_registry: { path: registry } }, "-unavailable")
  const mismatched = await childFor("integration", { committed_knowledge_registry: { path: registry } }, "-mismatched")
  descriptors.get(mismatched.actionID).action = { ...descriptors.get(mismatched.actionID).action, original_action_id: "wrong-action" }
  const roles = createRoles({ directory, ctx: {}, bridge: {
    async inspectAction(binding, action) {
      assert.equal(binding, parent)
      attempts.set(action.action_id, (attempts.get(action.action_id) ?? 0) + 1)
      if (action.action_id === unavailable.actionID) throw new Error("missing original descriptor")
      return descriptors.get(action.action_id)
    },
  },
    loadBinding: async id => bindings.get(id),
    updateBinding: async (id, update) => {
      const value = await update(bindings.get(id))
      bindings.set(id, value)
      return value
    },
    getSession: async sessionID => ({ id: sessionID, parentID, agent: "general" }),
  })
  const describe = async binding => JSON.parse((await roles.operate({ binding, operation: "describe-assignment",
    context: { id: "role-tool", messageID: "info", sessionID: binding.sessionID, agent: binding.agent } })).content)
  const read = (binding, requestedPath) => roles.authorize({ binding, event: { tool: "read", agent: binding.agent, input: { path: requestedPath } } })
  assert.deepEqual(await Promise.all([read(integration, registry), read(integration, registry)]), [true, true])
  assert.equal(await read(integration, canvas), false)
  assert.equal(attempts.get(integration.actionID), 1)
  assert.ok(bindings.get(integration.sessionID).scope.referenceDocuments.length)
  assert.equal(await read(verifier, canvas), true)
  assert.deepEqual((await describe(verifier)).sources, [{ id: "paper" }])
  assert.equal(await read(verifier, registry), false)
  assert.equal(attempts.get(verifier.actionID), 1)
  const resourceTask = await describe(results)
  assert.equal(resourceTask.render_output_dir, path.join(runRoot, "resources", "results"))
  assert.ok(resourceTask.readable_trees.find(tree => tree.root === resourceTask.render_output_dir && tree.types.includes(".png")))
  const fallback = await describe(unavailable)
  assert.equal(fallback.scope_recovery, "original_only")
  assert.equal(await read(unavailable, unavailable.scope.instruction), true)
  assert.equal(await read(unavailable, registry), false)
  assert.equal(attempts.get(unavailable.actionID), 1)
  assert.equal(await read(mismatched, mismatched.scope.instruction), false)
  parent.state = "attachment-rejected"
  assert.equal(await read(bindings.get(integration.sessionID), registry), false)
  delete parent.state
  parent.roleDispatches.push({ action: { action_id: "newer-rejected-action" }, childID: verifier.sessionID, rejected: true })
  assert.equal(await read(bindings.get(verifier.sessionID), canvas), false)
  await writeFile(path.join(runRoot, "runtime-terminal.json"), "{}")
  assert.equal(await read(bindings.get(integration.sessionID), registry), false)
  await assert.rejects(describe(bindings.get(verifier.sessionID)), /APA_ROLE_OPERATION_DENIED/u)
})

test("角色仍在运行时不发起续接，结果未入账时保留原派发供恢复", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "apa-role-reconcile-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const nativePath = path.join(directory, "result.json")
  await writeFile(nativePath, "{}")
  const parentID = "ses_parent"
  const childID = "ses_child"
  const actionID = "original-action"
  const task = { artifact_id: "artifact", artifact_path: "result.json", role: "english-writer", owner_actor_id: "writer", revision: "1" }
  let binding = { kind: "main", sessionID: parentID, roleDispatches: [{
    action: { action_id: actionID, run_id: "paper" }, admittedAt: 10, scope: { nativePath, task },
    input: { agent: "general" }, childID, childPromptID: "original-prompt",
    hostReturn: { raw: "original receipt", handle: childID }, parentID,
  }] }
  let child = { id: childID, parentID, agent: "general", outcome: "succeeded", time: { busy: 20, idle: 15 } }
  let blocked = "host_observation"
  const calls = []
  const roles = createRoles({ directory, ctx: {}, bridge: {
    async recordEvent(_binding, event) {
      calls.push(event.kind)
      if (event.kind === "continuation-intent") assert.match(event.message, /修订说明：核对指定小节的知识链接/u)
      if (event.kind === blocked) return { action: "reconcile", code: "CONTROL_CHECKPOINT_CAPACITY" }
      if (event.kind === "result") return { status: "pending_presentation", receipt: {
        schema_version: "phase21-owned-artifact-receipt-1.0", run_id: "paper", artifact_id: task.artifact_id, path: task.artifact_path,
        role: task.role, owner_actor_id: task.owner_actor_id, revision: task.revision, sha256: "sha256:" + "a".repeat(64), byte_length: 2,
      } }
      return { status: "observed" }
    },
  }, loadBinding: async () => binding, updateBinding: async (_id, update) => binding = update(binding), getSession: async () => child })
  const operate = async (operation) => JSON.parse((await roles.operate({ binding, operation, args: { action_id: actionID } })).content)
  assert.deepEqual(await operate("collect"), [{ action_id: actionID, status: "reconcile", code: "CONTROL_CHECKPOINT_CAPACITY" }])
  assert.equal(binding.roleDispatches[0].received, undefined)
  blocked = "result"
  assert.deepEqual(await operate("collect"), [{ action_id: actionID, status: "running" }])
  assert.equal(binding.roleDispatches[0].received, true)
  assert.deepEqual(await operate("resume-role"), { action_id: actionID, status: "running" })
  assert.deepEqual(calls, ["host_observation", "host_observation"])
  child = { ...child, time: { busy: 20, idle: 25 } }
  await roles.operate({ binding, operation: "resume-role", args: { action_id: actionID, feedback: "核对指定小节的知识链接" } })
  assert.equal(calls.at(-1), "continuation-intent")
  assert.deepEqual(await operate("collect"), [{ action_id: actionID, status: "reconcile", code: "CONTROL_CHECKPOINT_CAPACITY" }])
  assert.equal(binding.roleDispatches[0].accepted, undefined)
  blocked = undefined
  assert.deepEqual(await operate("collect"), [{ action_id: actionID, status: "accepted" }])
  assert.equal(binding.roleDispatches[0].accepted, true)
})

test("next 复用宿主已存在的原派发，角色结束缺稿时只登记一次原句柄续写", async (t) => {
  const h = await hostFixture(t)
  const parentID = "ses_recoveryparent"
  const childID = "ses_recoverychild"
  const runId = "result-recovery"
  const activationID = "msg_activation"
  const originalID = "original-enrich-results"
  const toolID = "call_original"
  const messageID = "msg_original"
  const directory = h.context.location.directory
  const runRoot = path.join(directory, "runs", runId)
  const cliDir = path.join(directory, "scripts", "v3")
  await Promise.all([runRoot, cliDir, path.join(directory, "config")].map(folder => mkdir(folder, { recursive: true })))
  await writeFile(path.join(directory, "config", "apa.local.json"), "{}")
  const instruction = path.join(runRoot, "instructions", "results.txt")
  const nativePath = path.join(runRoot, "native", "results.json")
  const args = { agent: "general", description: "task_enrich_late_results_r3", prompt: instruction }
  const original = { action: "dispatch", run_id: runId, action_id: originalID, host_action: "subagent", arguments: args }
  const task = { artifact_id: "results-r3", artifact_path: "reading/results-r3.json", role: "results", owner_actor_id: "results", revision: "3" }
  const receipt = { schema_version: "phase21-owned-artifact-receipt-1.0", artifact_id: task.artifact_id, run_id: runId, role: task.role,
    owner_actor_id: task.owner_actor_id, path: task.artifact_path, revision: task.revision, sha256: "sha256:" + "a".repeat(64), byte_length: 2 }
  await writeFile(path.join(cliDir, "events.json"), "[]")
  await writeFile(path.join(cliDir, "reading-session-cli.mjs"), [
    "import assert from 'node:assert/strict'; import { readFileSync, writeFileSync } from 'node:fs';",
    `const original = ${JSON.stringify(original)}, childID = ${JSON.stringify(childID)};`,
    `const receipt = ${JSON.stringify(receipt)};`,
    "const log = new URL('events.json', import.meta.url), events = JSON.parse(readFileSync(log));",
    "const output = result => console.log(JSON.stringify(result));",
    "if (process.argv[2] === 'event') {",
    "  const source = process.argv[process.argv.indexOf('--input') + 1];",
    "  const event = JSON.parse(readFileSync(source === '-' ? 0 : source));",
    "  if (event.kind === 'host_observation') {",
    "    assert.equal(event.action_id, original.action_id);",
    "    assert.equal(event.observation.agent_id, childID);",
    "    assert.equal(readFileSync(0, 'utf8'), 'Original child sessionID: ' + childID);",
    "    output({ status: 'observed' });",
    "  } else if (event.kind === 'continuation-intent') {",
    "    assert.equal(event.action_id, original.action_id);",
    "    output({ status: 'prepared', execution_id: event.execution_id });",
    "  } else if (event.kind === 'continuation-receipt') {",
    "    assert.equal(event.observation.agent_id, childID);",
    "    assert.equal(event.observation.tool_call.arguments.sessionID, childID);",
    "    assert.equal(readFileSync(0, 'utf8'), 'Original child resumed sessionID: ' + childID);",
    "    output({ status: 'observed' });",
    "  } else {",
    "    assert.equal(event.kind, 'result'); assert.equal(event.action_id, original.action_id);",
    "    assert.equal(event.observation.agent_id, childID);",
    "    output({ status: 'reading_complete', receipt });",
    "  }",
    "  events.push(event); writeFileSync(log, JSON.stringify(events));",
    "} else {",
    "  const continuation = events.find(row => row.kind === 'continuation-intent');",
    "  if (events.some(row => row.kind === 'result')) output({ action: 'complete', status: 'reading_complete' });",
    "  else if (!continuation || events.some(row => row.kind === 'continuation-receipt')) output({ action: 'wait', stage: 'reading', action_id: original.action_id, host_handle: childID });",
    "  else output({ ...original, kind: 'continuation', action_id: 'continuation-action', original_action_id: original.action_id,",
    "    host_handle: childID, execution_id: continuation.execution_id, arguments: { ...original.arguments, prompt: continuation.message, sessionID: childID } });",
    "}",
  ].join("\n"))
  h.addSession(parentID)
  h.addSession(childID, { parentID, agent: "general", time: { busy: 20, idle: 15 } })
  await h.prompt(parentID, activationID, { text: intent, skills: [{ id: skillName }] })
  const [bindingKey, binding] = [...h.storage].find(([, value]) => value.sessionID === parentID)
  h.storage.set(bindingKey, { ...binding, kind: "main", activationConfirmed: true, runId, runRoot,
    pendingAction: original, roleDispatches: [{ action: original, input: args, childID, childPromptID: "original-prompt",
      admittedAt: 10, messageID, toolID, scope: { instruction, nativePath, role: "results", task }, received: false }] })
  h.histories.set(parentID, [{ id: activationID, type: "user", text: intent }, {
    id: messageID, type: "assistant", content: [{ type: "tool", id: toolID, name: "subagent", state: {
      status: "completed", input: args, metadata: { sessionID: childID, status: "running" },
      content: [{ type: "text", text: "Original child sessionID: " + childID }],
    } }],
  }])
  const step = async operation => JSON.parse((await h.toolDefinitions.get("apa_step").execute({ operation }, { sessionID: parentID })).content)
  const log = async () => JSON.parse(await readFile(path.join(cliDir, "events.json"), "utf8"))
  const recoveredWait = await step("resume")
  assert.equal(recoveredWait.action, "wait")
  assert.equal(recoveredWait.host_handle, childID)
  assert.equal(h.storage.get(bindingKey).roleDispatches[0].received, true)
  assert.deepEqual((await log()).map(row => row.kind), ["host_observation"])
  assert.equal((await step("next")).action, "wait")
  h.addSession(childID, { parentID, agent: "general", outcome: "succeeded", time: { busy: 20, idle: 21 } })
  const recovered = await step("next")
  assert.equal(recovered.action, "dispatch")
  assert.equal(recovered.kind, "continuation")
  assert.equal(recovered.original_action_id, originalID)
  assert.equal(recovered.arguments.sessionID, childID)
  assert.match(recovered.arguments.prompt, /指定交付文件尚未落盘/u)
  assert.equal((await step("resume")).execution_id, recovered.execution_id)
  assert.deepEqual((await log()).map(row => row.kind), ["host_observation", "continuation-intent"])
  const retryCall = { action: recovered, input: recovered.arguments, childID, childPromptID: "retry-child-prompt",
    admittedAt: 25, messageID: "retry-message", toolID: "retry-tool", scope: { instruction, nativePath, role: "results", task }, received: false }
  const parent = h.storage.get(bindingKey)
  h.storage.set(bindingKey, { ...parent, roleDispatches: [...parent.roleDispatches, retryCall] })
  h.histories.get(parentID).push({ id: retryCall.messageID, type: "assistant", content: [{ type: "tool", id: retryCall.toolID, name: "subagent", state: {
    status: "completed", input: retryCall.input, metadata: { sessionID: childID, status: "running" },
    content: [{ type: "text", text: "Original child resumed sessionID: " + childID }],
  } }] })
  await mkdir(path.dirname(nativePath), { recursive: true })
  await writeFile(nativePath, "{}")
  h.addSession(childID, { parentID, agent: "general", outcome: "succeeded", time: { busy: 26, idle: 27 } })
  const finished = await step("next")
  assert.equal(finished.action, "complete")
  assert.equal(finished.role_collection.status, "accepted")
  assert.equal(h.storage.get(bindingKey).roleDispatches.filter(row => row.accepted).length, 2)
  assert.deepEqual((await log()).map(row => row.kind), ["host_observation", "continuation-intent", "continuation-receipt", "result"])
})

test("合并角色回执超限时保留派发，已接收的长诊断可分页取回", async (t) => {
  const h = await hostFixture(t)
  const parentID = "ses_longcollection"
  const directory = h.context.location.directory
  const runId = "long-collection"
  const runRoot = path.join(directory, "runs", runId)
  const cliDir = path.join(directory, "scripts", "v3")
  await Promise.all([runRoot, cliDir, path.join(directory, "config")].map(folder => mkdir(folder, { recursive: true })))
  await writeFile(path.join(directory, "config", "apa.local.json"), "{}")
  const records = await Promise.all([0, 1, 2].map(async index => {
    const childID = "ses_longchild" + index
    const nativePath = path.join(runRoot, "native-" + index + ".json")
    await writeFile(nativePath, "{}")
    h.addSession(childID, { parentID, agent: "general", outcome: "succeeded", time: { busy: 20, idle: index < 2 ? 21 : 15 } })
    return {
      action: { action: "dispatch", action_id: "role-" + index, run_id: runId },
      input: { agent: "general" }, childID, childPromptID: "original-prompt", admittedAt: 10,
      scope: { role: "reading-editor", nativePath }, received: true,
      hostReturn: { raw: "original receipt", handle: childID },
    }
  }))
  const feedback = ["字段".repeat(860), "问题".repeat(860), '需要核对引用🔬"\n'.repeat(900)]
  const action = { action: "dispatch", action_id: "next-dispatch", run_id: runId, host_action: "subagent",
    arguments: { agent: "general", prompt: "核对".repeat(1000) }, summary: { detail: "摘要".repeat(480) } }
  await writeFile(path.join(cliDir, "events.json"), "[]")
  await writeFile(path.join(cliDir, "reading-session-cli.mjs"), [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    `const feedback = ${JSON.stringify(feedback)}, action = ${JSON.stringify(action)};`,
    "const log = new URL('events.json', import.meta.url), events = JSON.parse(readFileSync(log));",
    "const output = value => console.log(JSON.stringify(value));",
    "if (process.argv[2] === 'event') {",
    "  const event = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--input') + 1], 'utf8'));",
    "  events.push(event.action_id); writeFileSync(log, JSON.stringify(events));",
    "  output({ status: 'rejected', code: 'CONTROLLED_REJECTION', fields: [feedback[Number(event.action_id.at(-1))]] });",
    "} else if (events.includes('role-2')) output(action);",
    "else output({ action: 'wait', action_id: 'role-2', host_handle: 'ses_longchild2' });",
  ].join("\n"))
  h.addSession(parentID)
  await h.prompt(parentID, "activate", { text: intent, skills: [{ id: skillName }] })
  const [key, binding] = [...h.storage].find(([, row]) => row.sessionID === parentID)
  h.storage.set(key, { ...binding, kind: "main", activationConfirmed: true, runId, runRoot, roleDispatches: records })
  const tool = async (name, args, sessionID = parentID) => {
    const reply = await h.toolDefinitions.get(name).execute(args, { sessionID })
    assert.ok(Buffer.byteLength(reply.content) <= 8192)
    return JSON.parse(reply.content)
  }
  const step = args => tool("apa_step", args)
  const collect = action_id => tool("apa_reading_role", { operation: "collect", action_id })
  const read = async reference => {
    let body = "", offset = 0
    do {
      const page = await step({ ...reference, offset })
      body += page.json_chunk
      offset = page.next_offset
    } while (offset !== undefined)
    return JSON.parse(body)
  }
  const collected = await collect()
  assert.equal(collected.count, 3)
  assert.deepEqual((await read(collected.response)).map(row => row.fields?.[0]), [...feedback.slice(0, 2), undefined])
  h.addSession("ses_longchild2", { parentID, agent: "general", outcome: "succeeded", time: { busy: 20, idle: 21 } })
  const next = await step({ operation: "next" })
  assert.equal(next.action_id, action.action_id)
  assert.deepEqual(next.arguments, action.arguments)
  assert.ok(next.response)
  assert.equal((await step({ operation: "next" })).action_id, action.action_id)
  t.after(await setupReadingPermissions(h.context))
  assert.deepEqual((await read(next.response)).role_collection.fields, [feedback[2]])
  assert.deepEqual((await read((await collect("role-2")).response))[0].fields, [feedback[2]])
  assert.deepEqual(JSON.parse(await readFile(path.join(cliDir, "events.json"), "utf8")), ["role-0", "role-1", "role-2"])
  h.addSession("ses_collectionfork", { fork: { sessionID: parentID } })
  await assert.rejects(tool("apa_step", next.response, "ses_collectionfork"), /APA_READING_RESTRICTED/u)
})

test("上传附件在宿主读取前清空，并持久保留处理范围", async (t) => {
  const host = await hostFixture(t)
  host.addSession("ses_attached")
  const event = await host.prompt("ses_attached", "msg_attachment", {
    text: "用 APA 分析附件", files: [{ uri: "data:application/pdf;base64,c2VjcmV0" }], skills: [{ id: skillName }],
  })
  assert.deepEqual(event.prompt.files, [])
  assert.deepEqual(event.prompt.skills, [])
  assert.match(event.prompt.text, /保存附件后，在新会话提供/u)
  assert.equal(event.metadata.apaReadingPermissions.removedAttachmentCount, 1)
  await assert.rejects(host.tool("ses_attached", "apa_step", { operation: "create" }), /APA_READING_RESTRICTED/u)
})

test("路径阅读会话随后收到 PDF 时保留原运行身份并停止接收新的阅读动作", async (t) => {
  const host = await hostFixture(t)
  const sessionID = "ses_later_attachment"
  host.addSession(sessionID)
  await host.prompt(sessionID, "original", { text: intent })
  const event = await host.prompt(sessionID, "later", { text: "这是论文附件", files: [{ name: "paper.pdf" }] })
  assert.deepEqual(event.prompt.files, [])
  const binding = [...host.storage.values()][0]
  assert.equal(binding.activationMessageID, "original")
  assert.equal(binding.state, "attachment-rejected")
  await assert.rejects(host.tool(sessionID, "apa_step", { operation: "create" }), /APA_READING_RESTRICTED/u)
})

test("通过项目技能工具激活时，额度绑定到提供路径的用户消息", async (t) => {
  const host = await hostFixture(t)
  const sessionID = "ses_late_budget"
  host.addSession(sessionID)
  const message = { id: "user-source", type: "user", text: `"${source}"\n${budget}` }
  host.histories.set(sessionID, [message])
  await host.tool(sessionID, "skill", { id: skillName })
  await host.toolDefinitions.get("apa_status").execute({}, { sessionID })
  const binding = [...host.storage.values()][0]
  assert.deepEqual(binding.admittedMessages, [{ messageID: message.id, text: budget }])
})

test("原会话首条明确授权随送达确认，后续授权优先且在插件重载后保留", async (t) => {
  const host = await hostFixture(t)
  const sessionID = "ses_initial_budget"
  const activationID = "msg_initial_budget"
  const firstBudget = "授权每篇阅读 12 次任务，总调用 96 次"
  const text = `${intent}\r\n${firstBudget}`
  host.addSession(sessionID)
  await host.prompt(sessionID, activationID, { text, skills: [{ id: skillName }] })
  const status = () => host.toolDefinitions.get("apa_status").execute({}, { sessionID })
  const admitted = () => [...host.storage.values()].find((binding) => binding.sessionID === sessionID).admittedMessages
  await status()
  assert.equal(admitted(), undefined)
  const activation = { type: "user", id: activationID, text }
  host.histories.set(sessionID, [activation])
  await status()
  assert.deepEqual(admitted(), [{ messageID: activationID, text: firstBudget }])
  const later = { type: "user", id: "msg_later_budget", text: budget }
  host.histories.set(sessionID, [activation, later])
  await status()
  host.histories.set(sessionID, [activation])
  t.after(await setupReadingPermissions(host.context))
  await status()
  assert.deepEqual(admitted(), [{ messageID: activationID, text: firstBudget }, { messageID: later.id, text: budget }])
})

test("续接提案仅接收在原会话送达的完整用户批准", async (t) => {
  const host = await hostFixture(t)
  const sessionID = "ses_continuation"
  const activationID = "msg_activation"
  const approval = "批准续接 sha256:" + "7".repeat(64)
  host.addSession(sessionID)
  await host.prompt(sessionID, activationID, { text: intent, skills: [{ id: skillName }] })
  const step = host.toolDefinitions.get("apa_step")
  assert.ok(step.input.properties.operation.enum.includes("authorize-continuation"))
  assert.ok(step.input.properties.operation.enum.includes("annotate-review-scope"))
  assert.deepEqual(step.input.properties.annotations.items.properties.fields.required, ["repair_scope"])
  assert.equal(step.input.properties.proposal_path.type, "string")
  host.histories.set(sessionID, [
    { type: "user", id: activationID, text: intent },
    { type: "assistant", id: "msg_model", text: approval },
    { type: "user", id: "msg_quote", text: "> " + approval },
    { type: "user", id: "msg_attachment", text: approval, files: [{ name: "report.txt" }] },
    { type: "user", id: "msg_authorized", text: approval },
  ])
  await host.toolDefinitions.get("apa_status").execute({}, { sessionID })
  const binding = [...host.storage.values()].find((item) => item.sessionID === sessionID)
  assert.deepEqual(binding.admittedMessages, [{ messageID: "msg_authorized", text: approval }])
})

test("首条消息的引文、代码、附件、冲突额度和模型文本不形成授权", async (t) => {
  const host = await hostFixture(t)
  const cases = [
    { text: `${intent}\n> ${budget}` },
    { text: `> ${intent}\n${budget}` },
    { text: `${intent}\n\`\`\`\n${budget}\n\`\`\`` },
    { text: `${intent}\n    ${budget}` },
    { text: `${intent}\n我考虑${budget}` },
    { text: `${intent}\n${budget}\n授权阅读总调用 96 次` },
    { text: `${intent}\n${budget}`, files: [{ uri: "data:application/pdf;base64,AAAA" }] },
    { text: `${intent}\n${budget}`, type: "assistant" },
  ]
  for (const [index, item] of cases.entries()) {
    const sessionID = `ses_untrusted_${index}`
    const messageID = `msg_untrusted_${index}`
    host.addSession(sessionID)
    await host.prompt(sessionID, messageID, { text: item.text, files: item.files, skills: [{ id: skillName }] })
    host.histories.set(sessionID, [{ type: "user", id: messageID, ...item }])
    await host.toolDefinitions.get("apa_status").execute({}, { sessionID })
    const binding = [...host.storage.values()].find((current) => current.sessionID === sessionID)
    assert.equal(binding.admittedMessages, undefined, `case ${index}`)
  }
})

test("原会话投递、分叉与失联状态保持各自的推进权限", async (t) => {
  const host = await hostFixture(t)
  host.addSession("ses_origin")
  host.addSession("ses_fork", { fork: { sessionID: "ses_origin" } })
  await host.prompt("ses_origin", "msg_active", { text: intent })
  host.histories.set("ses_origin", [
    { type: "user", id: "msg_old", text: budget },
    { type: "user", id: "msg_active", text: intent },
    { type: "synthetic", id: "msg_synthetic", text: budget },
    { type: "user", id: "msg_budget", text: budget },
  ])
  const result = await host.toolDefinitions.get("apa_status").execute({}, { sessionID: "ses_origin" })
  assert.equal(JSON.parse(result.content).source_count, 1)
  const current = [...host.storage.values()].find((binding) => binding.sessionID === "ses_origin")
  assert.deepEqual(current.admittedMessages, [{ messageID: "msg_budget", text: budget }])
  await assert.rejects(host.tool("ses_origin", "subagent", { agent: "general" }), /APA_READING_RESTRICTED.*apa_step.*dispatch/u)
  await assert.rejects(host.tool("ses_fork", "apa_step", { operation: "next" }), /APA_READING_RESTRICTED/u)
  const forkStatus = await host.toolDefinitions.get("apa_status").execute({}, { sessionID: "ses_fork" })
  assert.deepEqual(JSON.parse(forkStatus.content), { status: "fork", originalSessionID: "ses_origin" })
  host.storage.clear()
  await assert.rejects(host.tool("ses_origin", "read", { path: source }), /APA_READING_RESTRICTED/u)
  const recovery = await host.toolDefinitions.get("apa_status").execute({}, { sessionID: "ses_origin" })
  assert.equal(JSON.parse(recovery.content).status, "recovery")
})
