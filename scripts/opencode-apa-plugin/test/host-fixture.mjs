import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setupReadingPermissions } from "../session.mjs"

const skillName = "academic-paper-analysis"

export async function hostFixture(t, {directory: existing, publicationEvidenceMode} = {}) {
  const directory = existing ?? await mkdtemp(path.join(tmpdir(), "apa-session-test-"))
  if (!existing) t.after(() => rm(directory, { recursive: true, force: true }))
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
  const restart = async () => t.after(await setupReadingPermissions(context, { publicationEvidenceMode }))
  await restart()
  const addSession = (sessionID, attributes) => sessions.set(sessionID, { id: sessionID, ...attributes })
  const prompt = async (sessionID, messageID, body) => {
    const event = { sessionID, messageID, prompt: body }
    await sessionHooks.get("prompt")(event)
    return event
  }
  const tool = (sessionID, name, input = {}) => toolHooks.get("execute.before")({
    sessionID, tool: name, input, agent: "an_agent", id: "tool", messageID: "msg_tool",
  })
  return { restart, addSession, prompt, tool, context, histories, sessions, storage, toolDefinitions }
}
