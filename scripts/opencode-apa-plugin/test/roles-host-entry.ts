import { appendFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupReadingPermissions } from "./session.mjs"

export default {
  id: "apa-reading-session-permissions",
  async setup(ctx) {
    const root = ctx.location.project.directory
    const storage = {
      ...ctx.storage,
      async set(key, value) {
        if (value?.roleDispatches?.some((row) => row.hostReturn) &&
            (await readFile(join(root, "fixture-admission.txt"), "utf8")) === "interrupt") {
          await appendFile(join(root, "fixture-fault.log"), "raw host journal write interrupted\n")
          throw new Error("FIXTURE_INTERRUPTED_BEFORE_ROLE_JOURNAL")
        }
        return ctx.storage.set(key, value)
      },
    }
    return setupReadingPermissions({ ...ctx, storage })
  },
}
