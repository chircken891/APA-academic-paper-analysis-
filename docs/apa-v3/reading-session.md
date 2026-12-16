**APA 阅读会话入口**

新建运行冻结 `configured_setup.language_handoff:'source-only-1.0'`。Translation 之前，六科学角色、补缺角色和原文 Writer 只用文章实际原文语言新写分析、知识解释、标题、图注、读图说明及导图标签；禁止提前生成另一语言的对应内容。已有节点名称、别名、路径和原始引文作为身份或来源引用原样保留。只有 Translation 生成另一语言的正文、知识内容及展示文字；后续 Editor 和 Verifier 仅整理、核查已有双语，翻译补写仍交 Translation。已冻结旧绑定沿原合同恢复。

`scripts/v3/reading-session.mjs` 提供新配置化阅读的会话入口。它生成任务登记，保存科学阶段状态与阅读阶段 owned 检查点，并返回下一步。调用方提供当前宿主的实际能力证据，按各角色的冻结路由推进并准备渲染资源。正式发布仍需要单独的精确批准及既有受控事务。

**创建和预检**

先完成来源和解析产物准备，并取得本次阅读的明确授权和调用额度。运行不设时间限制，只受调用次数限制（`maxCalls`、`maxTotalCalls` 与续接额度）；`createReadingSession` 不再要求 `deadline`，传入会被忽略，旧绑定中的 `deadline` 保留为历史记录且不再执行。等待用户或压缩不消耗调用，也不使额度失效；额度耗尽或运行完成、被明确关闭后才关闭，之后续接仍须另行批准新的调用额度（`adopted_science` / `adopted_views`）并保留原记录。`scientificInput` 包含 `reading-first-1.0`、论文和运行身份、实际来源的绝对路径及 SHA-256/字节长度、文本 `context`，以及依 Evidence、Methods、Results、Interpretation、scientific-reading、Integration 顺序给出的六个 `role_artifacts`。`sourceLanguage` 依据原文确定。当前主会话身份写入 `sessionContext`，本库配置中的模型选择在创建时冻结。

```js
import {
  createReadingSession, nextReadingAction, recordReadingEvent, resumeReadingSession,
} from './scripts/v3/reading-session.mjs';

const session = await createReadingSession({
  repoRoot, runId, scientificInput, sourceLanguage,
  authorizationId, maxCalls, maxTotalCalls,
  sessionContext: { model, effort },
  hostProfile, evidence,
  includeRepairs: true,
});
```

`includeRepairs` 仅在本次授权包含相应修订时设置。可使用 `taskOverrides` 和 `scienceTaskOverrides` 指定任务字段；角色、科学产物身份、路径唯一性和权限仍会校验。配置的写作与展示模式决定实际运行合同。创建不会调用模型或执行 PDF 解析。

本次授权包含科学补缺时，向创建入口传入现有 `enrichmentPolicy`；其来源及权限原样冻结。会话另在 `reading_first_binding.enrichment_session_profile` 保存 `reading-session-enrichment-1.0`，用于选择本次接入行为。省略策略时沿原流程运行，已有绑定不升级。具体来源边界见[补缺指南](active-gap-enrichment.md)。

`hostProfile` 为当前宿主检测结果。`evidence` 由当前宿主提供，包括 `current_host`、`file_read` 和 `input` 的实际证据及引用。原生路由使用 `dispatch` 和 `fresh_context` 证据，OpenCode Go 角色使用 `external_api[role]` 证据。预检独立核查执行能力。会话实际写入并回读控制产物后提供 `control_write` 证据，创建或恢复后可通过以下事件补充当前证据。

OpenCode Go 首次执行的角色可复用本篇其他启用角色的能力证据。服务、模型、推理档位和凭据引用均须一致，观测证据须覆盖该角色需要的独立上下文、材料读取、产物提交及按需原页读取。预检记录证据来自哪个角色。Results 的资源处理和 Translation 的进度写入仍核对各自的观测证据。正式角色的完成状态由本篇的执行回执和产物校验确定。

```js
await recordReadingEvent(session, {
  kind: 'runtime-evidence', hostProfile, evidence,
});
```

**执行与记录**

宿主 API 子代理使用 `host-api` 选择。新单篇和批次冻结相应角色的服务、模型、档位、派发参数映射和宿主依据。创建时的 `hostApiAuthorization` 列明 `authorization_id`、获准的 `roles` 与允许读取的绝对材料路径 `read_paths`。可选的 `max_requests` 和 `max_tokens` 按本次授权填写；宿主须能强制执行相应上限。该路由同时受本篇的角色任务数与执行次数约束。

当前工具依据写在 `evidence.host_api[角色]`，给出 `status`、`source`（`tool-declaration` 或 `observed`）、`reference`、对应服务与模型、适用的档位及能力清单。基础能力是 `independent_context`、`file_read` 和 `owned_write`。原页读图需要 `visual_read`，Results 另需 `resource_process`，Translation 另需 `translation_progress`。恢复时重新核对当前宿主与冻结映射；所需授权或依据不足时，动作停在派发前。

首个获批角色直接使用正常派发指令。Controller 在宿主子代理列表中核对实际任务，关联请求参数、原始宿主回传、真实句柄及预登记的产物。身份取自宿主回传的模型元数据。匹配时登记 `verified`，缺少相应字段时登记 `unknown` 并单独核对完成情况，冲突时保留差异并停止接收。宿主明确拒绝和结果未知的尝试均保留在原账本；结果未知时，使用原动作、句柄及可恢复的父会话核对。

新建单篇和批量阅读统一使用 `configured-reading-2.4`。启用 Editor 时冻结 `reading-editor-1.5`。2.2 和 2.3 只用于读取和恢复已绑定的记录。已有 2.2／2.3／2.4 运行及已准备批次沿各自冻结版本、模型、预算和快照恢复。新阅读沿用六科学角色、单原文语言 Writer、Translation、可选 Editor、一次整体审查和最多一次局部复核；模型、用户选定的写作指导及压缩边界沿原冻结合同。未提供 `maxCalls` 时按 `min(8, maxTotalCalls - 6)`（启用 Editor）或 `min(6, maxTotalCalls - 6)`（普通模式）推导并冻结；低于编辑模式 4 或普通模式 3 时拒绝。

新阅读核对论文及用户提供的补充材料能够支持的关键结果。只有额外原始数据才能验证或复算的事项跳过。如实保留作者报告的结果，并写清会影响解读的材料间差异。缺少额外数据本身不影响阅读完成。

2.4 加强结果与作者解释的完整性，沿用同一阅读角色和额度规则。Results 和 Interpretation 交付同 ID 的详细 `result_modules`。Integrator 将规范模块映射到 `presentation.sections` 及已接收的两角色模块。原文 Writer 和首次 Overall Verifier 以请求的 `handoff.required_science` 为必读材料，配合 Integrator 的章节、术语、身份及冲突裁决使用。Integrator 在交接前记录有依据的裁决或尚不能裁定的分歧。若原文 Writer 仍发现实质矛盾，正常返回受控稿件，在有关段落保留两方说法、来源、归属及受限判断。首次整体审查使用既有实质问题格式登记成稿中的关键遗漏、误述或仍可在授权材料内核对的矛盾。

`maxCalls` 限制任务数量，补缺任务不计入阅读任务数量；`maxTotalCalls` 计入全部首次派发与原句柄续接的实际执行，并预留后续步骤所需额度。`host_update`、查询和等待不计入执行次数。`prior_calls=6` 保留科学任务基线，科学续接次数另账传递。

Controller 负责统筹、派发、状态与产物登记及确定性校验。所有 APA 阅读都允许 Controller 按需预读用户提供路径的 PDF 正文、页面和图表，包括等待 MinerU 期间。多文件输入先按用户明确的归属分组，未标明归属时查看内容，结合题名、作者、DOI 和补充材料标识核对关系。仅对仍有歧义的文件询问用户，确认后按论文派发。正式解析沿用原 MinerU 任务，科学核验由既有责任角色在原预算内完成。

新语言交接的翻译进度同时记录 `completed_presentation_text` 与 `remaining_presentation_text`。已完成展示译文与对应源文字指纹锁定，续接只处理剩余目录项；正文完成但展示目录未完成时继续原 Translation 任务。`progress_checkpoint.context_path` 随请求提供，调用现有 checkpoint CLI 时作为最后一个参数传入。

新派发的 2.4 局部修订会核对上一轮源稿与译稿的接收回执，经只读的 `translation_context_ref` 提供可复用译段及指纹。Translation 提交视图元数据和待译片段，Controller 将这些片段与已锁定片段、只读译段合成完整视图。角色回执保留本次提交的原始字节。已有翻译任务沿用其冻结的交付合同。

新检查点通过 `rendering_ref` 引用本运行 `control/candidate-renderings/` 下的渲染内容。恢复时按引用核对长度与 SHA-256。旧检查点继续按原指纹读取，下次保存时再将内嵌内容写为引用。终态归档记录最新检查点依赖的渲染文件与归档路径。

主 Controller 按动作消费字段白名单短摘要，最多 8192 UTF-8 字节和 8 个引用；更多信息沿完整状态文件按需查阅。常态不整读正文、角色包或规则源码，具体错误按定位读取。新翻译通过文件引用按需读取，进度清单锁定完成片段，续接只处理剩余 ID；清单不能代替完整性验收，既有镜像校验仍须执行。

所有桌面应用的电脑控制均须用户明确授权，包括启动、点击、截图及 Obsidian CLI `screenshot`、`eval` 等原生观察；Controller 和获派科学角色可用文件工具检查原 PDF 图。原生展示 `not_run` 不阻断交付或发布准备。实际启动、截图和点击与验收状态分开记录，信息不足标记 `unknown`。工作规则不构成宿主硬性拒绝，宿主权限配置另需授权。

`await nextReadingAction(session)` 返回 `dispatch`、`wait`、`await-user`、`reconcile`、`provide-input` 或 `complete`。会话先保存派发意图，再返回带冻结工具名、参数与动作身份的 `dispatch`。首次派发动作包含 `host_action`、`arguments`、`action_id`、`run_id`、`input_fingerprint` 和 `port`。再次询问下一步不会重发未知结果的动作。

原生动作按返回的 `host_action` 和 `arguments` 调用宿主。`host_action:'apa.opencode-go.execute'` 和 `port:'opencode-go'` 标识 OpenCode Go 动作，调用方将其 `action_id` 交给会话 CLI 的 `execute-external`，在同一 API 会话中可用 `executeReadingExternalAction(session, { actionId: action.action_id })`。执行器负责登记原始回执并接收结果。[命令行会话与回执](#命令行会话与回执)

下例适用于首次原生派发。`tool_call` 和 `raw_result_text` 来自实际调用。先记录 `host_observation`。宿主完成任务并写入已登记的 native 文件后，将同一原始派发观察用于 `result`。阅读阶段完成事件会接收该文件、保存 owned 结果并更新检查点。科学阶段结果事件消费其已记录观察。

如果宿主只允许在原父会话中续接子任务，检测档案应设置 `capabilities.task_continuation.continuation.requires_same_parent_session: true`。首次派发时，在原始 `observation.parent_session_id` 记录实际发起调用的父会话 ID。创建或恢复 Controller 时，用 `evidence.current_host.session_id` 提供当前父会话 ID。Controller 在登记和发出续接动作时核对两者，缺少证据或 ID 不一致时返回具体原因。

```js
const action = await nextReadingAction(session);
// 确认 action.action 为 'dispatch' 且是首次原生派发后，
// 调用 action.host_action，传入 action.arguments，完整保留实际工具回传。
const observation = {
  action_id: action.action_id,
  run_id: action.run_id,
  input_fingerprint: action.input_fingerprint,
  port: action.port,
  tool_call: { name: action.host_action, arguments: action.arguments },
  raw_result_text: actualRawResultText,
};
await recordReadingEvent(session, {
  kind: 'host_observation', action_id: action.action_id, observation,
});
// 宿主任务完成并写入其登记的 native 路径后：
await recordReadingEvent(session, {
  kind: 'result', action_id: action.action_id, observation,
});
```

真实宿主进度可以通过 `host_update` 记录。提供宿主事件 ID 时放在事件的 `host_event_id`；缺少事件 ID 时使用观察内容指纹去重。进度观察需要原 action、可核对的宿主任务句柄、实际查询工具及原始回传。相同事件重复提交保持幂等，同一 ID 的不同内容会被拒绝。

原生任务需要在原宿主上下文继续工作时，先登记唯一 `execution_id`。`hostProfile.capabilities.task_continuation` 必须提供当前宿主、原上下文可用性、续接工具及参数的实际依据，能力未知或原句柄缺失时返回具体缺失项。以下事件保存意图和额度，随后由 `nextReadingAction` 返回一次续接动作。

```js
await recordReadingEvent(session, {
  kind: 'continuation-intent', action_id: originalActionId,
  execution_id: executionId, message: boundedContinuationInstruction,
});
const continuation = await nextReadingAction(session);
// 仅在返回 dispatch 时调用其 host_action 和 arguments。
await recordReadingEvent(session, {
  kind: 'continuation-receipt', execution_id: continuation.execution_id,
  observation: {
    execution_id: continuation.execution_id, action_id: continuation.action_id,
    agent_id: continuation.host_handle, status: 'observed',
    tool_call: { name: continuation.host_action, arguments: continuation.arguments },
    raw_result_text: actualRawResultText,
  },
});
```

结果无法确认时记录 `status:'outcome_unknown'`，额度继续占用，后续动作要求核对原执行。重复意图或回执保持幂等，冲突内容拒绝。任务最终完成仍使用原 `action_id` 与原派发观察提交 `result`。Translation 的续接会核对该任务进度清单，将剩余章节和知识节点 ID 加入请求，并保留已完成片段的指纹；最终稿继续通过完整结构与双语镜像校验。2.4 镜像同时校验各节段落数、知识正文和知识小节的段落结构，以及图表与知识的放置索引是否落在相应的小节段落内。源稿变化后，译稿续接须使用与当前源稿指纹匹配的进度。在 2.4 流程中，译文段落登记进度前须保留源稿中对应的知识应用链接。旧进度已锁定译文时，若最终验收能唯一定位缺失链接，原 Translation 可在一次收尾续接中为该段已有文字补回链接。校验器去掉新增的链接标记后，整节必须与原锁定指纹一致。通过后沿用原进度清单和预算。

`computer-control-observation` 单独记录操作事实，`observation` 包含唯一 `event_id`、`coverage`（`complete`、`partial` 或 `unknown`）、`source_reference` 和 `operations`。每项操作记录 `operation`、`application`、`occurred_at`、原始 `tool_call` 与 `raw_result_text`。确认没有操作时可以依据完整记录提交空数组；缺少记录时保持未知。结束动作的 `computer_control` 返回这些事实，与 `native_presentation.status` 分开，不授予操作权限。

新建单篇及新准备的批次冻结 `boundary-reminders-4.0`。Methods 与 Results 均已接收后、首次整体审查前，`nextReadingAction` 返回 `await-user`、`kind:'compaction-reminder'`、本次暂停标识、提醒和可复制的压缩提示词。Controller 展示提醒后结束本轮，等用户在该会话回复“继续”，再用 `nextReadingAction(session, {pauseReply})` 关联回复。重复推进、跨进程恢复和只读查询都能找到同一暂停。首审沿用已准备的请求标识和候选。宿主阈值仍控制自动压缩。

提示词包含可用的运行和论文身份、原预算、来源及产物引用、检查点和绑定路径等续接元数据，并要求压缩时保留已完成阶段、下一步、关键科学结论及证据、限制、待决事项和真实任务句柄；完整角色模型策略按需从绑定路径回读。未知字段标明未知，原文及角色全文不写入提示词。首次保留研究设计、证据、方法、数值、比较条件和分歧。第二次保留双语候选、图表、Canvas、知识对照、指纹与审查范围。生成提示词不增加模型调用。

渲染前的 `provide-input` 会要求 `render-assets`。会话从 Results 的受控清单读取来源文件、SHA-256 和字节长度，调用方提供可选渲染参数：

```js
await recordReadingEvent(session, {
  kind: 'render-assets', renderOptions: {},
});
```

候选通过 `materializeConfiguredReadingCandidate` 生成。修订候选使用第二个预登记版本，整体审查和局部复核仍由原运行合同限制。`complete` 的 `publication_source` 可交给既有发布准备接口；它不授权写入正式库。

若审查将实质问题交给 renderer，会话返回 `provide-input` 和 `renderer-repair`。完成实际修复后，以该事件提供更新的 `renderOptions`。图片裁切修复通过 `resourceRepair` 登记，图片写入原运行的 `resources/renderer-repair/`，清单项沿用 `reading-resources-1.0` 的资源字段：

```js
await recordReadingEvent(session, {
  kind: 'renderer-repair',
  resourceRepair: { resources_root: repairedResourcesRoot, resources: repairedRows },
});
```

修复限于首次整体审查已定位的 renderer 图号，并绑定同一来源、同一物理页或 DOCX 图号与段落位置。派生图片使用新的相对资源路径及指纹。原 Results 清单、图片、科学回执和首版候选继续作为基线，派生清单及原审查回执保存到 owned 检查点。恢复时重新核验这些绑定和实际图片字节，冲突重试被拒绝。两语候选与发布准备使用已核验的派生资源。会话核验受影响输出的变化后，准备原有的一次局部复核。

首次整体审查已定位错误复用的共享知识条目时，通过 `renderer-repair` 的 `knowledgeResolutions` 提交改链。每项填写 `issue_id`、`knowledge_id`、`from_path`、`target_path` 和 `to_canonical_key`。控制器核对审查问题的范围、首版候选的错误目标和当前已登记的新目标。改链保存到 owned 检查点，以已接收的原稿重渲染两语候选，进入原有的一次局部复核。若同轮还需换图，分别登记改链和换图。

**科学补缺**

入口预登记 Evidence、Methods、Results 三个初始补缺任务，仅派发实际有缺口的角色。`includeRepairs:true` 时再登记三个后期补缺任务；未使用的登记不消耗调用，也不加入发布依赖。每项任务使用自身的 native、owned、指令路径和 `source_root`。

初始补缺按既有科学输出中的重要缺口分组，全部接收后才进入原文 Writer、Translation、可选 Editor 和整体审查。设本批尚未准备的补缺角色数为 N，Editor 启用时 E=1，否则 E=0，2.1 派发前以执行账本占用加上尚未准备的补缺及后续步骤核对 `maxTotalCalls`，并满足语言阶段 `maxCalls`；已登记预留不重复计入。这里的后续步骤为 Writer、Translation、可选 Editor 和一次审查，不预留 r2。不足时返回 `reconcile` 和 `READING_FIRST_CALL_BUDGET_EXHAUSTED`。

新补缺会话中，首次审查的 science 问题会在预算判断前把两种语言加入修订范围。流程为科学补缺、原文 Writer 修订、Translation、可选 Editor、一次局部复核；仅译稿中的 writer 类问题仍只修译稿。后期补缺角色数与完整修订链均计入原总预算，语言修订另受原 `maxCalls` 约束；不足时在补缺派发前保存 `completed_with_limits`。`includeRepairs:false` 与补缺策略可以同时使用，此时审查后的科学缺口直接按有限完成处理。

2.4 首次整体审查以 `repair_owner:'science'` 登记需要科学处理的分歧。在既有授权和调用额度内，可用 `scientific_gap` 指派 Evidence 核对原始事实、Methods 核对设计或条件、Results 核对结果及图表关系，并指定目标小节。仅能由 Integrator 或 Interpretation 裁定且现有角色无法处理时，保留未决问题，Controller 报告受限结果和单独科学修订的需要。局部复核沿用首次审查记录与指定小节，仅检查已报告问题和两语影响。

补缺沿用原 `host_observation`、`host_update` 和 `result` 事件。Editor 仍按首次审查基线与 `repair_scope` 修改，混合责任问题全部处理完后才进入局部复核。

**中断恢复**

```js
const restored = await resumeReadingSession({ runRoot });
await recordReadingEvent(restored, { kind: 'runtime-evidence', hostProfile, evidence });
const next = await nextReadingAction(restored);
```

`runRoot` 为原运行的绝对目录。恢复使用科学状态、原登记和 owned 阅读检查点，并依据冻结的配置重新核对当前宿主及实际依赖。后续个人配置的修改不会改写本次绑定。创建时核对并保存主会话身份。宿主可显式选择冻结模型时，后续主会话变化不改变该绑定。宿主实际继承主会话模型时，还需核对当前身份与冻结身份一致。

已存请求与结果会重新校验。原生任务收到 `wait` 时沿原句柄等待，收到 `reconcile` 时核对原派发和真实回传。已登记的 Go 任务中断后，沿同一运行根和原 `action_id` 调用 `execute-external`，由执行器读取检查点及回执。已发送而结果未知的请求保持待核对。已完成审查的候选恢复需要重新提供相同的 `render-assets`，会话重新生成并核验已有候选和已审指纹后准备发布引用。

2.4 运行已接收两语稿和适用的 Editor、尚未生成首次候选或请求审查时，若原论文标识误取了主文 SHA-256 的前 30 位，经用户明确授权可记录 `identity-correction`。事件的 `authorization` 含 `run_id`、`authorization_id`、`user_reply`、当前阅读检查点内的 `checkpoint_fingerprint`、`source_sha256`、`from_paper_id` 和 `to_paper_id`。会话核对主文指纹，并要求新标识为 `pap_` 加同一 SHA-256 的前 32 位。授权追加到下一份受控检查点，保留原科学输入、已接收回执和调用账本。同一授权可重复提交。候选、整体审查及完成后的发布来源使用修正标识；重新打开会话时核对修正前后的两个检查点。应用修复代码仍走 `rebind` 流程。

**Results 阶段从 Claude Code 续接至 Codex**

用户明确选择改用 Codex 时，若 Evidence 和 Methods 均已接收，且 Results 有原 Claude Code `TaskStop` 成功回执，可以通过会话 `create` 创建续接记录。`runId` 使用 `<原 runId>-codex`。输入 `scienceMigration: {sourceRunId, sourceCheckpoint, transcript, stopResultLine, userReply}`，其中 `sourceCheckpoint` 取原科学状态的 `fingerprint`，`transcript` 是原宿主 JSONL 绝对路径，`stopResultLine` 是停止回执所在的 1 起始行号，`userReply` 保存实际批准原话。仍需提供 `repoRoot`、独立 `authorizationId`、与原运行相同的 `maxTotalCalls`、当前 `sessionContext`、`hostProfile` 和预检 `evidence`。会话从原受控状态读取来源、原文语言、科学输入和剩余任务范围。

续接会话冻结当前已保存的 Codex 模型策略，保留原 Evidence 和 Methods 的所有者、回执和文件路径，并把原账本作为前缀。已停止的 Results 派发及其续接仍消耗实际额度。新 Results 通过现有派发和接收入口执行，原未登记裁图不能当作已接收资源。恢复时检查原科学状态指纹和复用回执。仅适用于未进入下游阅读阶段且其余科学角色尚未派发的原运行。

阅读控制槽在创建时有限预登记，默认数量为 `16 + 8 * maxTotalCalls`；可通过 `maxControlCheckpoints` 明确增加。它控制本地记录容量，不增加模型调用额度。槽容量不足时返回 `reconcile` 和 `CONTROL_CHECKPOINT_CAPACITY`，并保留最后一个有效检查点。损坏、冲突或缺少回执的控制产物需要核对，不能静默退回旧状态。

Codex 科学角色的首次派发若仅填错指令文件 SHA-256，可以在核实原任务收到更正、实际核验正确哈希并完成后，经明确授权恢复其已有结果。控制器对照冻结请求核查哈希所在行和其余参数，按真实派发回执提取句柄，并验证原任务的哈希核验、完成状态和原生产物。宿主证据由操作方从实际记录采集。

在原 `result` 事件中加入 `instruction_hash_recovery`，字段为 `authorization_id`、`native_sha256`、`verification` 和 `completion`。产物哈希带 `sha256:` 前缀。`verification` 提供原句柄和含已核验哈希的原始证据，`completion` 提供原动作 ID、原句柄及 `collaboration.list_agents` 的原始终态回执。两份证据均采用 `raw_result_text` 和可回读的 `raw` 证据。控制器保留首次派发的拒收记录，验证通过后接收原生产物并沿原账本推进。恢复过程不增加模型调用。

**明确批准的 Editor 拒收后恢复**

已获批准的 Editor 修订因越界被拒收、原稿仍未符合校验，且账本能容纳原句柄续写与尚未执行的局部复核时，`next` 自动返回原 Editor 的续接动作。控制器给出越界字段并为本次重交指定独立输出位置。真实宿主回执与新稿校验通过后，控制器重新渲染修订候选，派发原定的局部复核。

如需按现行校验重新验收已归档的原稿，若用户已批准恢复，且拒收原因为 `READING_FIRST_REPAIR_SCOPE_EXCEEDED`，可提交 `recover-rejected-editor` 事件，重新验证已有 `presentation-r2` 的原始 native／owned 字节、宿主观察、首次审查范围和完整 Editor 合同。该接口支持当前绑定的 Editor 版本，适用于一次整体审查后、尚未派发局部复核的状态。

```js
await recordReadingEvent(session, {
  kind: 'recover-rejected-editor',
  authorization: {
    authorization_id, reason,
    checkpoint_fingerprint, rejection_fingerprint,
    max_additional_calls: 1,
  },
});
```

两个指纹必须对应当前已保存的终态检查点及其 `state.rejection`。2.2、2.3 和 2.4 直接核对持久化执行账本，禁止传入 `host_calls_used`，并须在原总预算内为局部复核留有额度。事件需要本次用户明确批准，配置或剩余额度不能代替授权。恢复不会调用模型；它在新 owned 检查点的 `state.repairRecoveries` 追加批准、原检查点、原拒收及新的验证结果。原终态、请求事件、拒收回执和调用计数保留。同一批准重复提交保持幂等，发生冲突或字节变化时拒绝。

范围校验允许插入审查 `visual_ids` 明确批准的新图旁条目；新增条目的 notes 仅可引用该审查的 `section_ids`，既有条目和相对顺序继续按原规则校验。其余列表和范围外内容保持。恢复成功后重新物化第二版候选，再使用既有的一次局部复核；原模型、来源、额度和发布权限保持原合同。

补缺任务在 `source_root` 写入快照后、结果接收前中断，恢复返回 `reconcile`，调用方核对原任务并沿原事件接收。尚未登记的快照不会被视为已登记来源漂移，也不会自动取得来源身份。已接收结果及其来源沿原检查点和指纹恢复，不重新派发。

本入口的自动化测试使用合成宿主及合成论文产物。真实宿主派发、科学阅读、原生 Obsidian 展示和正式发布分别需要对应的实际证据与授权。

## 续接额度与候选修订

先执行 `npm run apa:session -- inspect-continuation --run-root <运行目录>`，也可向会话发送 `{kind:'inspect-continuation'}`。只读报告给出检查点指纹、问题 ID、待协调结果、剩余任务键、确定缺口、按已完成翻译任务的实际续接次数估计的余量和建议额度。已观测但未接收的 Editor 先走原 `result`；登记拒收后，可按符合条件的 `recover-rejected-editor` 恢复，或重新推算所需任务。账本中有未观测执行时先协调实际宿主结果。

用户批准后发送 `{kind:'authorize-continuation',authorization:{authorization_id,reason,checkpoint_fingerprint,max_additional_calls,max_additional_review_rounds,issue_ids}}`。新增执行上限可高于确定缺口。新增复核轮数仅可为 0 或 1，`includes_local_review` 单独报告本链是否要用复核。新增任务键和拥有者绑定随授权进入检查点。运行 ID 或论文 ID 已登记发布时拒绝续接，包括已被接替的运行；同一授权可重交，同号异内容报冲突。旧 `repairContinuation` 与 `reviewExtension` 用于读取历史检查点。会话终态和需追加额度的修订返回同一份推算报告。若原科学补缺任务未登记，报告给出科学范围未获授权的具体原因。余量按剩余翻译任务数乘本运行同一方向已完成任务的最大实测续接次数，已完成且无续接计为 0，没有可用历史时每任务计 1。原页图型更正可附 `chart_type_corrections`，其图、节点和来源须符合原范围校验。在 `source-only-1.0` 运行中，该字段可更正已有图型的 `panel`。按原次序提交同一组 `knowledge_id`，复用已接收的原文 `label` 以及已有的 `panel_label`，因为已有译稿按图型下标引用标签，且这类续接可能直接进入 Editor 和复核。需要新增图型或改写标签、图注时，走已授权的科学补缺和 Translation。旧绑定沿用冻结的双语校验。

对于已登记来源中的多项原图问题，若审查将科学问题归给 Results，且每项均有可核对的原页定位，检查结果可列出 `original_page_results_repair`。批准时沿用检查点、问题 ID 和完整原页范围，将追加执行数和追加复核轮数均设为 0。Results 集中核对这些问题，后续由原文 Writer、Translation 和已启用的 Editor 修订候选，再进行一次局部复核。

已完成一次局部复核的旧运行，如果前次批准的原页补核已经验收，控制器可利用新复核列出的实质问题、先前接收的图件和来源定位准备新提案。提案明确列出每个问题关联的原页、各责任角色和需要追加的任务位。用户明确批准后才启用额外的一次局部复核，执行仍计入原总预算。

首次整体审查只留下一个由 Results 负责且已定位原 PDF 的实质图型缺口，且原运行未登记后期 Results 任务时，可在 `inspect-continuation` 传入 `original_page_chart_repair:{issue_id,visual_id,source_id,panel}`。整图使用 `panel:null`，分面使用实际标识。用户批准时将同一对象写入 `authorize-continuation.authorization`，绑定原检查点和问题 ID，两项追加额度设为 0。会话随后追加一项持久化 Results 任务。

Results 从指定原页确认图型，保留图像、原图注和既有图型，在 `visual_corrections` 的 `chart_types` 末尾补入该图型。已有适配的方法节点时引用其 ID，需要新增节点时随受控回执提交 `chart_knowledge`。在 `source-only-1.0` 绑定下，标题、段落、图注和图型标签等新写内容只用原文语言。例如，英文论文的知识条目使用 `title:{en:"…"}` 和 `paragraphs:{en:["…"]}`，中文论文的语言键为 `zh-CN`。图型的 `label` 使用同一语言键。命名分面可附 `panel_label`，例如英文原文的 `panel_label:{en:"Time series"}`。既有节点身份和来源引文按原样引用。原文 Writer 写入 `knowledge_content`，Translation 提供译文的 `knowledge_content` 和 `presentation_text`，再由适用的 Editor 整理两稿并沿用一次局部复核。旧运行依其冻结的语言合同接收。一般科学缺口沿用原有科学范围授权。

同轮存在已定位的知识改链问题时，`original_page_chart_repair.knowledge_resolutions` 按项记录 `issue_id`、`knowledge_id`、`from_path`、`target_path` 和 `to_canonical_key`。控制器核对已审的错误目标及当前登记的新目标，以原稿重渲染验证改链。经用户批准的一处译文更正可以写入 `translation_correction:{language,section_id,before,after}`。控制器在旧译稿限定小节中核对唯一匹配，将更正传给待派发的 Translation，并在接收译稿时核对替换结果。两类同期修订随已有的一次局部复核验收。

`review_unroutable` 保留 Verifier 原回执，按问题 ID 报告缺字段、可用范围和描述中明确引用的 ID。Controller 可用 `annotate-review-scope` 补齐可定位范围。显式注记使用 `annotations:[{issue_id,fields}]`，仅可填报告中的缺失字段。反引号内或含连字符的 ID 唯一匹配时可省略 `annotations`，由 Controller 形成确定性范围注记。需要原 Verifier 澄清时，对同一 `action_id` 使用 `continuation-intent`、`continuation-receipt`，再用 `{kind:'accept-review-scope',execution_id}` 接收单独的原生范围文件。宿主续接计一次实际执行，余额不足先推算和授权。补齐后进入 `revision_required`，按责任方安排修订。新增方法目录条目可链接候选中已有方法身份，两个语言版本的链接一致。

`npm run apa:session -- inspect-candidate --run-root <运行目录>` 读取已登记的候选文件清单，`--revision <整数>` 可选定版本。报告分别给出 `consistency` 和 `links`；修改、缺失、多出文件均使整体失败。缺少原渲染清单时报告不可用。

用户要求改候选时，登记 `{kind:'user-revision',request:{revision_id,request,repair_owner,scientific,target_entries,repair_scope}}`，renderer 修订另带 `affected_paths`。内部 `request` 字段保留原话；Controller 定位条目、选择 Writer、Editor 或 renderer，并记录是否涉及科学内容。角色继续使用原有受控产物。涉及科学内容的修改需要一次局部复核；现有任务绑定、调用余额和复核轮次均够用时直接修订，缺少任一项才申请续接批准。标题、措辞及呈现修改还须保留对应文本中的数字、常用单位、引用目标和图表编号，通过范围、链接和双语镜像检查后使用原审查。若这类修改需新增额度，在同一批准请求中给出零调用选项：获准发布已审稿后，在正式 Wiki 中人工编辑。用户选择此方案且尚未新增调用时，用 `{kind:'retain-reviewed-candidate',revision_id}` 保存该选择并回到已审候选。

如要修正已披露的轻微错误，可在科学修订请求中添加 `review_issue_refs`，逐项给出批准清单中的 `review_receipt_fingerprint` 和 `issue_id`。局部复核按这两个字段回填验证结论，其余待修意见继续保留。Verifier 在核准小节发现独立实质错误时，用 `new_issue_ids` 登记其本轮编号，并填写证据位置、责任方和完成条件。仅补充已有问题的图号或页码时，在 `issue_outcomes` 中保留原意见关联。

续接提案的 `review_source_scope` 逐条列出回执指纹、轮内意见 ID、来源 ID 和物理页码。批准后，这些页码进入局部 Verifier 的冻结指令和 OpenChamber 的读页权限。缺少来源定位的意见列在 `review_source_limits` 中。如果本轮只能核对指定裁图，Verifier 在 `review_crop_fallbacks` 登记实际采用的裁图路径和沿用的前审证据，再给出复核结论。

用户指定、已有科学角色回执确认原文内容且由主会话核对回执及来源定位的单点事实更正，可以使用发布入口的 `user_corrections` 零调用路径。每项记录候选路径、唯一匹配的 before／after、原文位置和用户原话，两语分别列出；在批准清单展示后随同一事务写入，原审查记录保持不变。该路径限于数值、符号、系数、单位或方向词；段落论证与导图、导航结构修改仍按上述责任角色修订和局部复核处理。受限完成状态本身不授予发布资格，仍使用正式追加额度和复核续接入口。

新建角色、修订和补缺任务冻结 `dispatch_message_profile:'instruction-path-1.0'`。原生派发消息仅为指令文件路径。观察时对消息去除首尾空白后与冻结路径完全比较，其他结构化参数逐项保持一致。控制器在观察和接收结果时各核验一次指令文件指纹。Go 执行器从冻结请求读取指令文件。没有该行为字段的旧绑定按原消息协议校验。原生任务沿原句柄续接时，仍使用既有冻结续接消息及进度合同。

## 命令行会话与回执

`npm run apa:session -- create --input <JSON文件> --export-dir <目录>` 创建会话。`next` 与 `resume` 使用 `--run-root <运行目录>` 和 `--export-dir <目录>`，新进程可通过 `--runtime-input <runtime-evidence.json>` 提供当前运行证据。三个命令返回派发动作时，完整动作写入导出目录，已有同名内容冲突会报错。创建时省略 `instructionProfile` 即使用 `configured-reading-2.4`，也可在输入顶层显式提供。`--input -` 可从标准输入读取。

**原生角色**

将返回的工具名和参数原样交给当前宿主，使用 `event --input <JSON文件>` 提交观察和结果事件。以下命令从文件保存实际回传字节并生成宿主回执。

```sh
node scripts/v3/reading-session-cli.mjs event --run-root "<运行目录>" --input "<事件 JSON>" --runtime-input "<runtime-evidence.json>" --raw-result "<原始回传文件>" --export-dir "<动作导出目录>"
```

`--raw-result -` 从标准输入读取原始返回，此时事件须从文件提供。转录证据可用 `--source <文件>` 记录路径与指纹，两种证据参数互斥。恢复时以原先的 `action_id` 和实际任务回执登记相应事件。缺失或未观测的容量信息保持未知。`npm run apa:controller:audit -- <日志路径> <线程ID>` 按线程给出 Controller 调用的覆盖程度及可识别事件，宿主回执仍由实际调用提供。

**OpenCode Go 角色**

创建含外部角色的运行时，`externalApiAuthorization` 随绑定冻结。填写本次授权的 `authorization_id`、`roles`、整篇允许的外部任务数 `max_tasks`、每项任务允许的 HTTP 请求数 `max_requests` 和每个请求的输出 token 上限 `max_tokens`。限流重试也计入该任务的 HTTP 额度。各项数值取自本次授权。配置保存、合成材料验收与真实论文的出站范围分别确认。

为外部科学角色指定解析文本时，在创建输入的 `sciencePayloads[role].external_api_parser_files` 中列出获准出站的文件，使用相对该篇 `parseRoot` 的路径。Evidence 需要本篇文本，派发时绑定文件字节数与 SHA-256。预检通过并记录原派发意图后，将下一动作的 ID 传给同一会话 CLI。新进程通过 `--runtime-input` 提供当前宿主和已选角色的能力证据。

Evidence 和 Methods 需要核对原页时，在各自的 `sciencePayloads[role].external_api_visual_source_ids` 中填写获准用于图像核对的 PDF 或 DOCX 来源 ID。预检核对模型的图像输入声明及角色的 `visual_read` 观察证据。派发绑定所选原件及其指纹，模型通过 `inspect_assigned_visual` 请求指定页或嵌入图。执行器在本地读取原件，仅向接口发送所选图像。省略此项或传入空数组时，角色按文本材料执行。正式图像资源及清单由 Results 提交。

科学补缺使用已有缺口中的 `source_kind:'original_page'` 和 `source_ids`，为外部 Evidence、Methods、Results 绑定本次获准的原件图像。空或省略的来源 ID 沿用该任务已有的冻结 `original_sources` 范围，只提供其中 PDF／DOCX 的只读图像工具。执行前核对该角色的读图能力与本地工具证据；原件路径和指纹沿冻结记录校验，未分配来源会被拒绝。定向图型修正进一步限制到已批准的来源和物理页。补缺 Results 只读核对原页并提交补缺产物，裁图与资源清单仍由普通 Results 任务负责。没有原页缺口时保持文本补缺路径。

策略中已登记的 `original_page` 衍生来源通过 `parent_source_id` 绑定冻结原件字节，工具仍使用衍生来源 ID。其 `locator` 使用 `apa-source:<parent_source_id>#page=<物理页>` 或 `page=<物理页>`，读图限制在该页；无法确定物理页时返回 `READING_FIRST_ENRICHMENT_VISUAL_LOCATOR_REQUIRED`，待补齐来源定位后继续。

```sh
node scripts/v3/reading-session-cli.mjs execute-external --run-root "<运行绝对路径>" --action-id "<已登记的动作 ID>" --runtime-input "<runtime-evidence.json>"
```

执行进程按运行绑定的引用读取凭据。OpenCode Go 的受管凭据使用已确认的知识库根目录和当前 Windows 用户解析。在运行根的 `.opencode-go/<动作 ID>/` 中可以关联各轮请求、响应、工具结果和产物指纹。`receipt.json` 保存本地执行器的原始回执，各轮 HTTP 响应另行标识。执行器负责把回执和角色产物登记到对应科学或阅读阶段。中断后重复上面的命令，保留原运行根和已登记的动作 ID。执行器先读取已有检查点，已发送且结果未知的请求保持待核对。有明确 `Retry-After` 的限流按服务给出的时间和剩余额度恢复。[外部 API 角色接入指引](../../.agents/skills/apa-setup/references/external-api-role-models.md)

CLI 可在独立进程中查看当前暂停。查询无需导出目录，会返回 `run_id`、`pause` 和 `blocker`。宿主展示提醒和压缩提示词后结束本轮。收到用户在原会话的新回复“继续”后，才建立回复记录并提交给 `next` 或 `resume`。

```sh
node scripts/v3/reading-session-cli.mjs inspect-pause --run-root "<运行目录>"
node scripts/v3/reading-session-cli.mjs next --run-root "<运行目录>" --export-dir "<动作导出目录>" --runtime-input "<runtime-evidence.json>" --pause-reply "<本次回复.json>"
```

普通宿主由 Controller 转达时，回复文件使用以下结构。三个标识取自本次提醒，`user_reply` 取自实际收到的用户消息。有宿主会话标识或消息引用时，分别附上 `host_session_id` 和 `message_ref`。API 的 `pauseReply` 直接接受同一对象。

```json
{
  "mode": "relayed",
  "run_id": "<本篇运行标识>",
  "boundary_id": "before-writer",
  "pause_id": "<本次暂停标识>",
  "user_reply": "继续"
}
```

转达方式记录“会话转达，身份未经独立核验”。可回查 Codex 宿主记录时，以 `mode:'host-record'` 指定 Codex 会话目录中对应 rollout JSONL 的绝对路径 `source_reference`，以及从 1 开始的 `reminder_line`、`reply_line`。运行时核对会话、作者角色、提醒标识和回复顺序，保存消息引用及核验结果。一次回复仅解除对应暂停。重启时仍须按需补交当前运行证据，已有派发意图的动作沿原任务核对。

新建运行仅使用 `methods-results-accepted` 和 `before-review`。回复只解除本次暂停，实际压缩须另有宿主记录。冻结 `boundary-reminders-3.0` 的运行在四个原边界继续校验会话、消息顺序和暂停标识。冻结 `boundary-reminders-2.0` 的旧单篇及已准备批次按原快照运行。已支持 `explicit-boundary-ack-1.0` 的旧 CLI 在收到用户回复后使用 `--ack-compaction-boundary <原提醒边界>`，旧持久 API 在同一会话再次调用 `nextReadingAction`。四个边界标识为 `evidence-accepted`、`methods-results-accepted`、`before-writer` 和 `before-review`。


## Results 资源交接

2.2、2.3 和 2.4 为 Results 预登记 `resources/results` 输出目录及 `science/results-resources.json` 受控清单。原生 Results 使用本次绑定的解释器和冻结脚本，向标准输入传入 UTF-8 JSON，从标准输出读取清单。

```sh
"<已选 Python>" -B "<冻结代码根>/scripts/lib/reading-resource-tool.py"
```

请求指定来源、输出目录和项目。PDF 使用物理页及可选点坐标裁剪，DOCX 指定原始 media、图号和段落位置。程序化加载可沿用 Go 资源工具中的 `runpy.run_path`；使用模块导入时，在启动该解释器时传入 `-B`，以免在冻结目录生成 `__pycache__` 或 `.pyc`。该参数只作用于本次进程。

Results 按来源合并返回的 `reading-resources-1.0` 项，写入指定 native 清单，并核查图像和裁剪结果。每项保留源文件与生成文件的路径、指纹、长度和定位。Results 的 `resource_manifest.path` 使用派发提供的 `owned_manifest_path`，并附 `resources_root`、清单原始字节的 `sha256` 和 `byte_length`。Integrator 将该对象原样写入 `visual_handoff.resource_manifest`，`presentation.visuals` 的 `id`、`path`、`source_id`、`locator` 须与清单一致。Controller 接收清单，验证身份、来源和产物。采用已有科学产物时，在首次派发 Writer 前按原 Integrator 的运行目录和运行 ID 核验资源路径、清单回执、源定位和图片字节。检查点恢复及发布准备会重新核验。


**来源发现、解析与会话认领**

按用户指定的文件路径或本库 `Clippings/` 目录发现来源。目录只取当前层普通 PDF，显式 DOCX 补件另列。先按路径、长度和 SHA-256 核对登记，再按用户归属或材料中的题名、作者、DOI 与补件标识分组，最后核对论文身份。只对未决项提问，可排除材料、确认共用附件或只处理已确认的论文。零篇停止，一篇留在原会话。多篇由发起会话统一解析，全部成员核验通过、明确失败或获准终止后，仅为已通过且授权齐备的成员新开独立会话。保留每篇原始批准、预算、运行编号和共享代码快照。

分组返回 `mode: pending` 时，`pending_groups` 统计待核对的组数，`undecided` 统计待核对的文件数。OpenCode 的 `pending_indices` 给出前 32 个待核对编号。按需用 `inspect-sources` 分页查看，补全后用 `group-sources` 提交全套分组。只有用户明确选择“只处理已确认论文”时，才允许暂缓未决文件并按已确认范围分流。

自动核对优先使用共同题名、DOI 或当前登记中同一论文的主文和补件指纹。遇到从图表或方法直接开始的补件，`identity` 填写主文完整题名。控制器核对主文原页、同目录唯一匹配的作者年份和长题名文件名、补件页内标识及 DOI 冲突。只有前缀或文件名相似时仍须核对。多篇按 `next_operation` 调用 `batch-prepare`，缺少预算时在统筹会话一次询问全批每篇的额度。

OpenCode 后端及插件持续运行时，可在等待解析期间结束回复。单篇完成或全批结束后，只向原会话投递一次合成事件。原会话核验产物与语言，遇到缺少授权、语言歧义或阶段暂停时等待真实用户回复。通知不授予权限。查询只读，禁止用模型轮询。宿主中断或投递未确认时，重新进入后沿原任务用 `next` 或 `resume` 恢复。

`reading-intake-sources-cli.mjs discover --root <绝对库根>` 从标准输入接收含 `inputs` 的 JSON。返回稳定编号、文件指纹、登记关联与各目录跳过数。将原 `discovery` 和 `groups` 交给同一 CLI 的 `resolve`。每组使用主文编号 `main` 和补件编号数组 `supplements`。用户已明确给出分组时标明 `explicitGroups`，自动分组附首页依据 `previews`。待核项目保留编号，`excluded` 与 `deferUnassigned` 按用户决定填写。目录确认后沿原清单复查。将同一输入、逐篇选项 `byMain`（以主文编号为键）、`defaults` 和 `origin` 交给下述 `prepare-selection` 动作。它按确认的新读篇数选择单篇或批次，零篇时返回核对依据。

`node scripts/v3/reading-intake-cli.mjs <动作> --vault-root <绝对库根> --input <请求JSON>` 也可省略 `--input` 从标准输入读取。单篇使用 `prepare-single`，传入 `paper`、`defaults` 和 `origin`。其中 `origin` 记录发起会话的 `sessionID` 和真实激活消息 `activationMessageID`。批次使用下列命令，清单也传入 `origin`。准备阶段只冻结身份和选项，尚未发放启动提示。


```text
node scripts/v3/reading-batch-cli.mjs prepare --root <绝对库根> --manifest <清单JSON路径>
node scripts/v3/reading-batch-cli.mjs prepare --root <绝对库根> --batch <批次ID> --pdf <PDF绝对路径> --pdf <另一PDF绝对路径> --options <默认授权项JSON路径>
node scripts/v3/reading-batch-cli.mjs status --root <绝对库根> --batch <批次ID>
```

清单使用 `schema_version: 'reading-batch-request-1.0'`、可选 `batchId`、`defaults` 与 `papers`。`defaults` 保存实际批准的 `authorizationId`、`maxTotalCalls`、可选 `maxCalls`、`sessionContext: {model, effort}`、`includeRepairs`、`enrichmentPolicy` 与可选的 `instructionProfile`；每个 `papers` 条目含 `pdf`，可含 `supplements`、`doi`、`title`、`paperId`、`runId` 及各自的授权项覆盖。`--options` 文件直接保存 `defaults` 对象。新批次省略 `instructionProfile` 时，每篇在准备时冻结 2.4。可在 `defaults` 或单篇条目显式选择 2.4。已准备的批次按各篇已冻结的版本启动，省略版本时从原批次标记读取。额度和模型必须来自本次批准，文档和现有配置不代替执行授权。

单篇的 `control/reading-intake.json` 和批次成员的 `reading-batch-run.json` 均冻结 `intake_profile: 'reading-preparse-1.0'`，并由运行引用绑定指纹。原批次登记仍在 `.runtime/apa-reading-batches/`。沿用旧快照创建的批次按原记录恢复。

| 动作 | 输入与结果 |
|---|---|
| `start` | 传单篇 `runRoot` 或整批 `batchId` 和发起会话 `sessionID`。登记事件并启动原 MinerU。每份材料的产物在本次解析根的 `<source_id>/`，请求及完整回执在 `control/preparse/<尝试号>/`。 |
| `status` | 只需运行根或批次 ID。结果落盘显示 `result-pending-verification`。未知执行状态先核实原进程。 |
| `wake`、`ack` | 宿主传原会话 ID 与 `event_id`。只有 `deliver` 为真才投递。依实际回执登记 `delivery`，区分收到、推进、失败、未知或取消。 |
| `next`、`resume` | 发起会话核验清单、正文语言与授权。按运行编号提供 `confirmations`，各项含 `sessionID`、`messageID`、`sourceSha256` 和 `sourceLanguage`。补充授权置于 `authorizations` 对应成员，保留真实 `messageID`，以及获批的 `hostApiAuthorization` 或 `externalApiAuthorization`。外发额度逐篇提供。 |
| `claim` | 单篇原会话或已获派的批次成员以 `runRoot` 和自身 `sessionID` 认领。本篇回执连同 `intakeSessionID`、实际 `hostProfile` 和 `evidence` 交给冻结的会话 CLI 执行 `create`。 |
| `retry`、`close` | 发起会话传本篇 `runRoot`、`sessionID` 和含 `authorization_id` 与 `user_reply` 的 `approval`。重试另传 `approval.attempt` 指明原失败尝试。科学控制器尚未创建时，明确终止且无活跃消费者才可关闭。 |

`status` 读取短检查点与发布元数据，输出阶段、实际调用计数、下一动作、待用户决定事项和队列位置；单篇摘要上限为 8192 UTF-8 字节，新版成员的阶段提醒同时带有 `boundary_id` 和 `pause_id`。预检失败时显示当前阻塞，恢复后显示仍待回复的暂停。队列要求重新批准时，按原队列请求核对批准标识和清单指纹。本批实际登记的 Raw 补充来源另行汇总。状态读取不打开论文、科学角色正文或完整科学状态。多篇不设并发上限，宿主限流时保留原调用及回传，按宿主允许的时间沿原动作恢复；未知执行结果先核对原句柄，不自动增加各篇额度。

**快照绑定与重绑**

新运行准备时对 `scripts/`、`Schema/`、`prompts/`、`docs/apa-v3/` 和 `package.json` 建立内容寻址快照，位置为 `.runtime/apa-code/<哈希>/`。同一代码树的运行共用一份只读快照；先复制、校验，再原子发布。运行绑定保存代码根、正式数据根、文件清单、Git 提交号及运行目录中的未提交补丁。CLI 根据运行绑定在快照进程中执行；配置、来源、解析、候选和运行记录始终使用显式正式库路径。快照沿祖先目录使用库根已有的 `node_modules`。

源码采集、Git 证据、私有快照复制和字节校验在全库锁之外进行。`.runtime/apa-code.lock` 内只执行短时同步操作，确认已核验目录或原子公布新目录，并登记运行引用。其他进程持锁时排队，最多等待 10 分钟。`READING_RUNTIME_SNAPSHOT_BUSY` 附锁所有者进程号、锁创建时间和已等待时长；死进程遗留锁可自动回收。同进程重入报告 `READING_RUNTIME_SNAPSHOT_LOCK_REENTRY`，调用栈给出重入位置。

`inspectReadingRuntime` 对照绑定的快照检查字节。库内代码变化不会改变在途运行，快照本身被改动则拒绝继续。需要应用修复时，先比较新旧快照及相关测试，再通过明确批准的 `rebind` 事件记录切换。批准沿用运行时修复的字段；单运行使用 `run_id` 和 `checkpoint_fingerprint`，批量范围使用 `run_ids` 和按运行 ID 索引的 `checkpoint_fingerprints`。每个运行独立核对自己的检查点和新旧指纹，重绑后通过新进程继续。原冻结提示、模型、预算和已接收回执保持。

使用 `recordReadingEvent(session, {kind:'inspect-runtime-rebind'})` 取得新旧指纹、变更文件及当前检查点。核对测试证据并取得批准后，发送 `{kind:'rebind', approval}`；成功返回 `READING_SESSION_RUNTIME_RESTART_REQUIRED`。随后用原 CLI 的 `resume` 或 `next` 启动新进程，入口按已保存的批准链选择新快照。批准范围变化或未列入批准的运行会被拒绝。

重绑写入前先核对会话检查点容量。若中途退出，恢复按受控回执决定完成切换或撤销待切换状态；仅对本次预登记且尚无回执的准确字节，核验后保留到原控制目录的 `.abandoned-<SHA-256>` 路径并记录映射。已有回执和其他字节不受该恢复分支处理，原运行的任务及预算继续保留。

**旧绑定的运行时漂移检查**

2.2、2.3 和 2.4 绑定冻结运行时文件、Schema 和提示的指纹。`inspectReadingRuntime({manifest})` 对照当前文件并列出变化路径及前后 SHA-256；运行时变化须先审阅具体差异和相关测试结果。`validateRuntimeRepairApproval` 校验批准对象：`authorization_id`、`run_id`、`checkpoint_fingerprint`、`previous_runtime_fingerprint`、`current_runtime_fingerprint`、`changed_files` 和 `test_evidence`，其中 `changed_files` 按路径排序，逐项包含 `path`、`old_sha256`、`new_sha256`，增删一侧为 `null`；`test_evidence` 为非空数组，逐项包含 `path`、`sha256` 和 `byte_length`。批准对象只接受列出的字段，测试证据路径可相对于冻结仓库根目录或使用绝对路径。校验会回读文件及证据，确认批准范围仍对应当前运行与检查点。批准不会改写原绑定或扩大原任务预算。 `nextReadingAction` 发现变化时返回 `kind:runtime-drift`、差异清单和当前 `checkpoint_fingerprint`。用户审阅精确变更及测试证据并明确批准后，使用 `recordReadingEvent(session, {kind:'runtime-repair-approval', approval})` 记录；成功返回 `recorded` 与新运行时指纹。会话将批准链写入独立受控检查点，恢复时读取批准链；未通过校验返回 `READING_SESSION_APPROVAL_INVALID`。

批准涉及 JavaScript 执行文件时，返回 `READING_SESSION_RUNTIME_RESTART_REQUIRED`，须在新进程恢复后继续，确保使用获批代码。2.2、2.3 和 2.4 的 `sections`、`science_sections` 和 `frozen_support` 保存原始指令内容；`frozen_support` 包括科学索引说明和角色回执规则。批准磁盘提示文件变化后，同一运行继续使用这些已冻结内容，原请求和原绑定保持。

Results 清单接收前会保存原宿主观察、科学输出和清单的精确字节。若清单已写入、回执尚未写入时中断，恢复将依据持久记录重新核验来源、图片和清单字节，再补齐受控回执；文件变化会阻断接收。

**终态与自动回收**

新建单篇与批次准备时读取所选库根目录的 `AGENTS.md`。只有用户批准后，在该文件单独写入 `- 本库启用 APA 新运行发布后 Eval 自动回收。` 才冻结 `eval_retention.mode=automatic`，其余新建运行冻结 `preview`。移除该行可暂停新增删除。旧绑定、已准备批次及预演不会因此升级。自动操作仅覆盖默认 `Eval/apa-v3/` 目录下归属已核实的本篇文件。

原有终态回收与发布后的 Eval 回收分别记账。单篇和批量均先由生产者登记文件，发布时固定 `eval-retention-plan.json`。队列确认提交及修正依赖后，逐文件回读归档并复核指纹和消费者。保留初始控制记录、最后一个有效检查点、重绑依据、回执、发布和修正凭据、解析定位与所有来源。未发布、终止和受限完成均不触发新增回收。生产者清单缺失、文件漂移或链接异常时保留并报告。

查询使用发布队列 `status --run`。已发布运行若在新增回收中断，可对原运行的会话 `event` 提交 `{"kind":"retry-eval-retention"}`。入口回查原批准和事务，只处理已登记的本篇计划。恢复时按 `eval-retention/` 内映射选择原样文件或解压 gzip 到独立临时目录，比对归档与原始 SHA-256 和长度，再恢复到原相对路径。已存在且内容不同的文件保留待核。

生产者登记自己生成的临时文件、字节指纹与运行归属。发布成功并写入 `publication/RESULT.md`、`publication/VERIFICATION.json` 后，或用户明确终止运行、决定不再续接 `completed_with_limits` 后，保存终态并执行回收。仅处于 `completed_with_limits` 状态仍保留续接能力，不自动删除。

用户终止使用 `{kind:'terminate', authorization_id, user_reply}`；明确关闭受限完成使用 `{kind:'close-with-limits', authorization_id, user_reply}`。保留实际用户原话与授权身份，并先核对尚在执行的宿主任务；未完成任务仍有执行消费者时保留其所需文件。

回收先把已登记的宿主句柄、原始回传和恢复补丁复制到运行的 `host/` 并核对字节，保留原路径到归档的映射及清单。确认快照文件清单、提交号和补丁已持久化后，释放该运行的快照引用；仍被其他在途运行引用的快照保留。原有终态回收只删除本流程登记的 `.tmp/` 内文件和无引用快照，未知文件、库外文件及仍有执行消费者的内容保留并报告。快照进程仍在执行时延后删除，退出后由入口完成回收。历史冻结记录不改写，旧运行不自动套用回收规则。

回收全程保留单篇 consumer。归档、压缩和字节校验完成后，全库锁只用于复核登记及提交指针、登记认领、原子移到退役路径并释放引用。随后在锁外删除已认领的退役路径。中断时沿同一认领记录恢复，即使其他运行已重建同哈希的规范快照路径，重试仍只处理原退役对象。

**模块提交和局部复核**

新建 2.4 运行在配置中冻结 `reading-revision-1.4`。已冻结为 1.3、1.2、1.1 或缺少修订版本的运行与批次沿用各自原合同。Results 根据 Evidence 的顺序登记模块，拆分或合并时保留新旧 ID 和依据。OpenCode 角色通过 `describe-assignment` 查看本次可用的提交操作。分次提交时沿用上次成功回执的版本号或指纹。原句柄恢复后先查已保存内容和剩余 ID。原页核对在角色已获准的页内用区域坐标放大。

在 1.3 和 1.4 中，Methods、Results 和 Integrator 使用本篇冻结的已登记知识目录。Integrator 以 `knowledge_handoff` 登记原提议、所比较的路径、取舍理由、正文和图表位置。Review 按拟建、复用及论文内应用逐项核对，使用 `knowledge_decisions` 记录依据。跨目录同名歧义保留待核，只有获准的身份修正和发布变基可改动实际链接。

首审和局部复核共用本轮渲染时可用的登记身份。每项 `compared_paths` 须包含实际复用页，有候选时至少比较该项的一个候选。目录补查在本项 `catalog_comparisons` 逐页提供 `path`、来自目录条目 `content_sha256` 的 `sha256` 和关联理由 `reason`。程序核对冻结目录与本轮登记的身份及指纹。所有 `target_paths` 均须已经比较，论文内组合可拆解到多个已复用页。确无候选的新建项可提交空列表。

首审以渲染结果生成 `review_checklist`，每项在 `coverage` 中填写位置、判断及依据。1.3 的 `material_issue` 行须原样填写清单位置。1.4 可省略位置，若填写须与清单一致。两版均使用 `issue_id` 指向本次 `issues` 数组中从 1 起算的实质意见，并以 `requirement_id` 指明该意见下匹配的修订目标。单一隐式目标使用 `requirement-1`。同一意见可关联多个对象，逐行核对所在小节及模块、文件语言、知识身份或具体图号与面板。局部复核中，沿 `issue_outcomes` 的原问题编号与回执指纹匹配尚未解决的目标，新增问题沿用变更影响登记。必要材料缺失时记录 `unavailable` 和 `missing_evidence`，保留发布限制。局部复核可查阅同篇上下文，原页沿已批准的来源和页码读取。图型或测量标签变化时，Results 用 `chart_link_decisions` 说明保留或改指的理由，Review 对照原页、两语标签和实际知识定义判断。

实质问题写明原表述、支持的含义和证据。多目标、多责任或双语意见分别填写 `repair_requirements`，对应责任角色按目标提交改动。预检通过后由主会话核对文件、权限和正式收件。局部复核按 `requirement_outcomes` 区分已解决、未达条件和证据不足。仍有实质问题时查看 `review_diagnostics`，核对当前成果和精确续接提案，另行取得批准。

原审查意见由审查回执指纹和轮内编号共同定位。局部 Verifier 收到原意见、完成条件、两语渲染片段和完整候选文件引用，返回各原意见的判定、依据与当前轮仍待处理的意见编号。新明确的面板或比较写在本轮意见的来源定位中。

批次分组可在每篇标题下分别列出主文及附件。成员主会话的关联可从统筹会话的 `batch-status` 查看。返回 `next_offset` 时用该值作为下一次查询的 `offset`。逐篇核验记录给出事务、代次和已核验文件数。

**1.4 的审查证据与范围增补**

首审查看 `review_checklist`，按 `review_materials` 中的 ID 读取文件。材料清单只授予本次任务的读取权限。用 `review_sources` 中的材料 ID、来源 ID 和 `pdf-page` 物理页引用原文。若仅有核准的离散页码，使用 `pages` 中列出的页。解析块以从 0 开始的下标及物理页共同定位。局部审查沿原批准的页码和目标继续，预检的 `baseline_fingerprint` 对应本轮冻结材料。正式收件再查原动作、前轮回执、批准和文件内容。遇到过期诊断时保留草稿并查看具体文件或字段。

每个 `coverage` 项给出唯一的清单 ID。可核查项用 `finding.statement`、`supported_meaning` 和 `comparison` 分别写出成稿、原文支持的含义和比较判断。用 `paper_claim` 标明是否涉及本文科学主张，按实际问题保留分母、时段、方向和例外。证据引用使用 `evidence_refs`，每项含 `material_id` 和 `locator`。正文用 `block`，知识段用 `definition` 及语言，导图用 `card` 及卡片 ID，核对边时带上另一端 `to`。科学交接用 `module` 及核查项 ID，引用具体结果时附条目 ID。涉及本文的科学主张还须附授权原文页或能回查该页的解析块。

面板从实际图型链接按图号、面板、语言及同面板序号定位。整图的面板为 `null`。核对原图、`panel` 引用和目标解释，分别给出 `measurement`、`unit`、`transformation` 和 `reference`。保留相同知识 ID 时也要核对两语解释及应用。遇到所需材料缺失，先试获准替代材料，再在 `unavailable` 中记录 `missing_evidence`、`attempted_alternative` 和 `impact`。个体数据不足以独立复算时，已查清的报告值可以标为 `checked`，另记 `recalculation.status` 为 `not_run` 及 `missing_data`。

在 `review_scope_dependencies` 中查看共同知识应用、图块、小节及其呈现。针对实质意见给出 `related_target_decisions`，逐项用 `repair` 关联修订要求，或用 `exclude` 说明排除依据。在局部复核中，每项已解决要求引用 `review_read_targets` 对应的 `target_id` 和 `content_ref.sha256`，后者填入 `content_fingerprint`。按 `related_targets` 分别返回 `related_target_outcomes`，包括提要、导航、方法条目和画布卡片。预览出现 `truncated` 时沿原指纹续读完整片段。缺少必要证据时保留未解决状态。

已能分派的修订遗漏同一问题的相关章节时，先查原动作。下面两个命令均在运行所绑定的代码目录执行。

```powershell
node scripts/v3/reading-session-cli.mjs inspect-repair-scope --run-root <run-root> --action-id <action-id>
node scripts/v3/reading-session-cli.mjs amend-repair-scope --run-root <run-root> --input <amendment.json>
```

输入保留 `event_id`、`action_id`、`checkpoint_fingerprint`、`scope_fingerprint`、`review_receipt_fingerprint`、`issue_id` 和 `requirement_id`。每个 `targets` 项须给出 `kind` 为 `section`、小节 `id`、`language`、`permission` 和 `relation`。关系使用 `kind` 为 `shared-knowledge` 的已核实联系，同时给出原小节 `section_id` 和共同知识 `knowledge_id`。读权限用 `read`，写权限用 `write` 并附 `completion_condition`。增补须沿原责任、已授权语言和任务额度进行。已发动作保留原指令，原句柄交接时重新查询有效范围。其他依赖动作已经冻结时停止并核对具体冲突。路由缺失继续用原有 `annotate-review-scope`。正式发布后另见[跨事务核销](reading-minor-reconciliation.md)。
