import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { pauseReplyAfterNotice, readingIntent, readingPaths, setupReadingPermissions } from "../session.mjs"

const source = String.raw`D:\文献知识库\Clippings\含 空格.pdf`
const secondSource = String.raw`E:\原文\另一篇.pdf`
const budget = "授权本篇阅读 10 次任务，总调用 14 次"
const intent = `用 APA 阅读 "${source}"`
const skillName = "academic-paper-analysis"

test("明确阅读请求识别带盘符、中文、空格和引号的本地路径", () => {
  assert.deepEqual(readingPaths(`请用 APA 分析 “${source}”、${secondSource}`), [source, secondSource])
  assert.deepEqual(readingPaths("用 APA 分析 https://example.invalid/article.pdf"), [])
  assert.equal(readingIntent({ text: "请说明 APA 阅读的配置" }).natural, false)
  assert.equal(readingIntent({ text: intent }).natural, true)
  assert.equal(readingIntent({ text: "这里讨论 APA 阅读方法", skills: [{ id: skillName }] }).selected, true)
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

async function hostFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "apa-session-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const skillPath = path.join(directory, ".agents", "skills", skillName, "SKILL.md")
  await mkdir(path.dirname(skillPath), { recursive: true })
  await writeFile(skillPath, `---\nname: ${skillName}\n---\nIsolated fixture.\n`)
  const histories = new Map()
  const sessions = new Map()
  const storage = new Map()
  const toolHooks = new Map()
  const sessionHooks = new Map()
  const toolDefinitions = new Map()
  const context = {
    options: {},
    location: { directory, project: { directory } },
    event: { async *subscribe() {} },
    skill: { list: async () => ({ data: [{ id: skillName, name: skillName, path: skillPath }] }) },
    storage: {
      get: async (key) => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
      remove: async (key) => storage.delete(key),
    },
    tool: {
      hook: async (name, call) => toolHooks.set(name, call),
      transform: async (register) => register({ add: (tool) => toolDefinitions.set(tool.name, tool) }),
    },
    session: {
      hook: async (name, call) => sessionHooks.set(name, call),
      context: async ({ sessionID }) => histories.get(sessionID) ?? [],
      get: async ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      update: async ({ sessionID, metadata }) => sessions.set(sessionID, { ...sessions.get(sessionID), metadata }),
    },
    permission: { hook: async (_name, call) => { context.evaluate = call } },
  }
  t.after(await setupReadingPermissions(context))
  const addSession = (sessionID, attributes) => sessions.set(sessionID, { id: sessionID, ...attributes })
  const prompt = async (sessionID, messageID, body) => {
    const event = { sessionID, messageID, prompt: body }
    await sessionHooks.get("prompt")(event)
    return event
  }
  const tool = (sessionID, name, input = {}) => toolHooks.get("execute.before")({
    sessionID, tool: name, input, agent: "an_agent", id: "tool", messageID: "msg_tool",
  })
  return { addSession, prompt, tool, context, histories, sessions, storage, toolDefinitions }
}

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
  await assert.rejects(host.tool("ses_fork", "apa_step", { operation: "next" }), /APA_READING_RESTRICTED/u)
  const forkStatus = await host.toolDefinitions.get("apa_status").execute({}, { sessionID: "ses_fork" })
  assert.deepEqual(JSON.parse(forkStatus.content), { status: "fork", originalSessionID: "ses_origin" })
  host.storage.clear()
  await assert.rejects(host.tool("ses_origin", "read", { path: source }), /APA_READING_RESTRICTED/u)
  const recovery = await host.toolDefinitions.get("apa_status").execute({}, { sessionID: "ses_origin" })
  assert.equal(JSON.parse(recovery.content).status, "recovery")
})
