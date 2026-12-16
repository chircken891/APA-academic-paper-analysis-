# APA repository

按用户指定的文件路径或本库 `Clippings/` 目录发现来源。目录只取当前层普通 PDF，显式 DOCX 补件另列。先按路径、长度和 SHA-256 核对登记，再按用户归属或材料中的题名、作者、DOI 与补件标识分组，最后核对论文身份。只对未决项提问，可排除材料、确认共用附件或只处理已确认的论文。零篇停止，一篇留在原会话。多篇由发起会话统一解析，全部成员核验通过、明确失败或获准终止后，仅为已通过且授权齐备的成员新开独立会话。保留每篇原始批准、预算、运行编号和共享代码快照。按`docs/apa-v3/reading-session.md`调用 `reading-intake-cli.mjs` 的 `start`、`status`、`next` 和 `claim`。恢复时复用原解析回执。

Follow root `AGENTS.md`. Begin with `README.md` and `SETUP.md`. Configure this checkout through the repository `apa-setup` skill; do not invent model, parser or path answers for a new user.

Use `academic-paper-analysis` for reading papers. Use `apa-query` for writing-oriented questions about registered current library content, clues, synthesis, candidate ideas, requested section drafting, and topic or writing-project saving and selected updates. Follow the skill’s current interface availability. Each synthesis, ideation or drafting request uses one configured task in the current session or one supported native delegation. External novelty checks require an explicit request for one idea and a stated budget; saving and formal publication retain their separate intent and exact-approval requirements.

## Claude Code 宿主适配

The `.claude/skills/` entries for these three skills only let Claude Code load them; their single source is `.agents/skills/`. Read the source `SKILL.md` after invoking an entry, and change skill behavior only in `.agents/skills/`.

For a new configured reading, follow that skill's science Controller and recovery instructions. Preserve the original requests, host observations, task handles, accepted receipts and budget; conversation compaction alone is not a process restart. Historical runs are committed read-only evidence; retired bindings are rejected with `READING_BINDING_RETIRED`.

New single-paper and batch readings use `configured-reading-2.4` exclusively. They use `reading-editor-1.5` to generate a staged research-map Canvas for each language when the user selects Editor. Recover existing 2.2, 2.3 and 2.4 runs and prepared batches under their frozen contracts. New native task dispatches use `instruction-path-1.0` and the frozen instruction path verified by the Controller. Read current registered Canvas content and preserve existing node geometry when refreshing through the approved `map-refresh` maintenance entry.

For a native role, call Claude Code's Agent tool with the frozen arguments from the user-confirmed host configuration. Recover from its original host handle and actual receipt. When the session returns `apa.opencode-go.execute`, use the reading session CLI's `execute-external` with the registered `action_id` and original run root. Follow the route on each action in a mixed run. See `docs/apa-v3/reading-session.md` for the commands.

Paper notes explain the authors' actual procedures. In 2.4, retain the important results, comparison conditions, exceptions and authors’ explanations from each accepted module. Editor 1.5 combines the principle, its use in the paper and links to the relevant sections and registered knowledge node in each numbered, expanded section 3.1 entry. Shared nodes explain reusable methods, conditions and limits, with independent teaching examples where useful. Their paper indexes link to the sections that explain each application.

Single-paper and batch publication share the serial queue. Save approval under each run's `publication/` before waiting for the consumer lock; the waiting session enqueues and drains when it acquires the lock. Wait for live publication-lock owners and continue automatically with a new post-dry-run maintenance window. Follow `AGENTS.md` for exact `user_corrections`; report unsupported inputs without temporary bypass scripts.

The user may clear the default installation selections for MinerU, its global launcher, Better Embedded Canvas and companion writing skills. Report the available and missing items, targets and effects before installing the final selection. See `AGENTS.md` for the shared setup rules.

New readings use `reading-revision-1.4` and `boundary-reminders-4.0`. Pause after both Methods and Results have been accepted and before the first overall review. Wait for “继续” in the original session for each pause. Keep older bindings and prepared batches on their frozen contracts. The Verifier binds each finding to assigned materials, checks rendered panel links and records decisions on related locations. Keep disjoint repair permissions. Use the session scope amendment event for newly confirmed targets of the same issue. Only the assigned owners edit their drafts.
