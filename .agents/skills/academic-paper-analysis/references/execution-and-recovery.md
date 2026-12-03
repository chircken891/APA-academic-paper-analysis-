# 会话执行与恢复

## 新运行

确认项目绝对目录、用户提供的来源路径、实际论文语言、解析产物、授权范围、当前会话模型/强度及有限预算。通过 [reading-session](../../../../scripts/v3/reading-session.mjs) 创建会话，消费该会话生成的绑定、任务和控制记录。配置中的 `ready` 只报告配置及依赖；运行所需当前宿主及读写证据须通过独立 `reading_preflight`。

`createReadingSession(options)` 创建会话，`nextReadingAction(session)` 返回下一动作，`recordReadingEvent(session,event)` 保存真实事件。入口封装已有科学 Controller 和阅读运行时，主代理按各动作冻结的执行路由调用宿主工具或本地执行器。逐项 API 和输入示例见[会话接口说明](../../../../docs/apa-v3/reading-session.md)。

新会话固定在内容寻址的代码快照上，命令行入口按运行绑定选择快照进程；显式库根继续决定配置、来源、候选与运行记录的位置。库内脚本修改后继续使用原快照。修复需要通过 `rebind` 批准事件绑定新旧指纹、运行与检查点、相关测试证据，再以新进程恢复；一份批准可明确列出多个运行。旧绑定继续使用原运行时漂移检查。

新建单篇和批量会话统一冻结 `configured-reading-2.4`。启用编辑时采用 `reading-editor-1.5`。已有 2.2／2.3／2.4 运行及已准备批次沿原绑定版本、模型、预算和快照恢复。候选恢复时按已接受材料重算两语 Canvas 并核对字节。已提交论文的导图更新从现有登记材料准备 `map-refresh` 清单，按维护入口批准、写入或恢复。 [发布与维护](../../../../docs/apa-v3/reading-first-publication.md)

发布成功或用户明确关闭运行后，流程归档宿主原始证据，保存终态与回收记录，再释放快照引用。自动删除只覆盖本流程登记的无在途引用快照及 `.tmp/` 内运行文件；候选、句柄或回传仍有当前消费者时保留。`completed_with_limits` 仍可申请续接，只有明确决定不再续接后才触发终态回收。

| 动作 | 主代理操作 |
| --- | --- |
| dispatch | 会话已保存派发意图。原生动作按 `host_action` 和 `arguments` 调用宿主工具并保存真实回执。返回 `apa.opencode-go.execute` 时，使用已登记的 `action_id` 执行 `execute-external`，由执行器登记回执并接收产物。 |
| wait | 等待已经存在的真实宿主任务，保留原句柄。 |
| reconcile | 核对未知结果、冲突事件或控制记录容量，保留原状态，不自动重派。 |
| provide-input | 补齐明确缺少的已授权输入，不扩大论文来源。 |
| await-user | 保存状态后结束本轮，等待用户实际选择。 |
| complete | 按真实状态交付候选、限制和证据，发布单独处理。 |

科学阶段的 Evidence、Methods/Results、Interpretation、Synthesizer、Integrator 依次推进，Methods/Results 可并行。原文 Writer、Translation、可选 Editor 及整体审查由同一会话衔接。主代理不自行复制旧临时驱动或拼装另一套角色链。

本次明确授权补缺时，将原 `enrichmentPolicy` 传入会话入口。入口按缺口派发预登记的 Evidence/Methods/Results 初始任务，`includeRepairs:true` 才登记后期任务。新会话在绑定上独立冻结 `enrichment_session_profile`，策略原样保留。初始预留 Writer、Translation、可选 Editor 和一次审查，不预留 r2；额度不足返回 `reconcile` 和 `READING_FIRST_CALL_BUDGET_EXHAUSTED`。详见[补缺指南](../../../../docs/apa-v3/active-gap-enrichment.md)。

原生 Results 生成图像时，运行 `"<已选 Python>" -B "<冻结代码根>/scripts/lib/reading-resource-tool.py"`，通过标准输入传入 UTF-8 JSON，接收标准输出的清单。若需在程序中加载函数，沿用 Go helper 的 `runpy.run_path`，或在启动解释器时传入 `-B`。普通模块导入可能把字节码缓存写入冻结目录，导致恢复时的指纹核验失败。

## 恢复

使用 `resumeReadingSession({runRoot})`；先核对原进程和真实任务，进程仍活着时沿原进程继续。科学阶段以持久科学状态为准，交接复用原 request_preparing/checkpoint_pending/transferred 过程，阅读阶段以通过 owned 收据校验的检查点为准。定位文件仅帮助查找。

重复事件复用原处理结果，冲突事件保留原证据并核对。原生动作意图已存而回传未知时，沿原宿主句柄和回执核对。OpenCode Go 动作以原运行根和 `action_id` 再调用 `execute-external`，由执行器读回检查点和原回执，已发送但结果未知的请求保持待核对。检查点提交成功、定位指针滞后时按预登记控制槽与有效收据恢复，不能按文件时间挑选或遇到损坏就静默回退。见[命令行会话与回执](../../../../docs/apa-v3/reading-session.md#命令行会话与回执)。

保留原来源、模型、服务、请求和调用计数。运行不设时间限制，只受调用次数限制；旧绑定中的 `deadline` 仅作历史记录、不再执行，曾因“过期”关闭的旧运行可在剩余额度内继续。额度耗尽后续接须另行批准新的调用额度。`max_calls` 是任务数量上限，补缺任务不计入阅读任务数量；`max_total_calls` 计入全部首次派发及原句柄续接的实际执行，并为后续步骤预留额度，`host_update`、查询和等待不计入。保留 `prior_calls=6` 科学任务基线，科学续接次数另账传递。有限控制槽耗尽前返回 `CONTROL_CHECKPOINT_CAPACITY`，这表示本地控制记录需要处理，不改变模型预算。历史运行已提交，不再续接；非现行版本的绑定会以 `READING_BINDING_RETIRED` 拒绝。

部分宿主（如 DSH）派发后先返回激活通知，如 `{"kind":"activation","subagentId":"…"}`，真实结果稍后才到。把这第一次返回原样记录为 `host_observation`（`result_handle` 从中提取句柄），随后按 `wait` 动作等待；真实结果到达后记录为 `host_update`，再记录 `result`，原 observation 保持不变。运行中存在结果未知或待定的已派发任务时，不为同一论文启动新运行，先 `reconcile`。

## 修复

新 Verifier 实质问题通过 repair_owner 和 repair_scope 定位。Editor 修订从首次整体审查的不可变基线出发，仅修改关联章节、知识、图或明确指定的导图；其余内容、顺序、身份保留。原文修复经 Translation 同步，所有责任环节完成后才使用原有一次局部复核。

新补缺会话的 science 问题先完成已授权补缺，再修原文稿及译稿；仅译稿的 writer 问题保持单语修订。后期补缺与完整修订链在派发前共同检查原总预算，缺少额度或后期任务时保存 `completed_with_limits`。已写入但未接收的补缺快照在恢复时返回 `reconcile`，核对原任务后沿原事件接收，不自动登记或重派。

越界修订、无效范围或未定位实质问题保存为 `completed_with_limits`，保留实际回传和拒绝原因，已用调用照计，不自动重派，也不发出未执行的 review-r2。缺少已保存终态时只能报告待恢复，不能宣称终态已经持久化。

## Controller 统筹边界

Controller 仅负责派发、等待、状态与产物登记和确定性校验。禁止自行解析、抽取或阅读 PDF 正文、页面及图表，包括调用脚本、OCR、页面渲染或其他解析器来预读。等待 MinerU 时，只检查原解析任务状态、日志和输出完成情况，沿原进程等待；不得以准备后续操作或判断论文语言为由另行解析。来源路径、存在性、字节长度及 SHA-256 检查可以执行。身份和语言依据用户提供的元数据、既有登记或完成的解析产物；科学核对交由已获派的 Evidence、Methods、Results 等责任角色。

## Controller context budget

按动作读取字段白名单的短摘要，最多 8192 UTF-8 字节和 8 个引用；更多信息沿完整状态文件按需查阅。常态不整读正文、角色包或规则源码，具体错误按定位读取。版本化角色请求提供完整规则，科学交接继续按 science-index 的索引读取方式消费证据。新翻译通过文件引用按需读取，进度清单锁定完成片段，续接只处理剩余 ID；清单不能替代完整性验收，既有镜像校验仍须执行。

所有桌面应用的电脑控制均须用户明确授权，包括启动、点击、截图及 Obsidian CLI `screenshot`、`eval` 等原生观察；获派科学角色可用文件工具检查原 PDF 图；Controller 保持仅统筹。原生展示 `not_run` 不阻断交付或发布准备。实际启动、截图和点击与验收状态分开记录，信息不足标记 `unknown`。工作规则不构成宿主硬性拒绝，宿主权限配置另需授权。

### Stage compaction reminders

新配置化运行冻结 `boundary-reminders-2.0`。Evidence 完成、Methods/Results 完成、Writer 前和整体审查前分别返回 `await-user`、`kind:'compaction-reminder'`、`boundary_id`、提醒消息及压缩提示词。宿主展示消息和提示词后结束本轮。收到对应用户回复后，持久会话再次调用 `nextReadingAction`。若通过 CLI 跨进程恢复，将原提醒的 ID 传给 `next` 或 `resume`，例如 `node scripts/v3/reading-session-cli.mjs resume --run-root "<运行目录>" --export-dir "<动作导出目录>" --runtime-input "<runtime-evidence.json>" --ack-compaction-boundary before-writer`。该确认只消费指定边界，省略时新进程仍会提醒。旧快照须按精确批准重绑后才能使用新参数。宿主自动压缩继续沿用 `apa-setup` 中用户确认的阈值。

提示词包含可用的运行与论文身份、原预算、来源及产物引用、检查点和绑定路径等续接元数据，并要求压缩时保留已完成阶段、下一步、科学结论和证据、关键限制、待决事项及真实任务句柄；完整角色模型策略按需从绑定路径回读。未知字段标明未知，不塞入原文及角色全文。四阶段重点分别为：Evidence 后保留已提取设计和证据；Methods/Results 后保留关键方法、结果、数值和限制；Writer 前保留综合主线、分歧及 Writer、翻译、呈现的下一步；整体审查前保留候选路径、呈现版本、审查范围和最多一次局部复核。提示词由已有状态生成，不增加模型调用。等待不消耗调用，也不使任何额度失效。

## 底层接口和历史绑定

单独调试角色、低层 owned 产物及核对历史收据采用[底层 Controller 参考](controller-apis.md)。新功能使用会话入口，实际协议以版本化绑定及源码接口为准。

新原生角色、修订和补缺任务绑定 `dispatch_message_profile:'instruction-path-1.0'` 后，宿主消息只含冻结的指令文件路径。消息首尾空白可忽略，其余部分与该路径完全相等。模型、推理强度、任务名和独立上下文参数保持严格匹配，控制器在观察和接收时核验指令文件指纹。原生角色沿原句柄续接时，使用已冻结的续接消息、目标句柄和进度合同。Go 执行器从冻结请求读取指令文件。旧绑定保持原消息校验规则。

## 多会话并行阅读

用户在一个会话对多篇文献提出 APA 阅读时，默认逐篇新开独立宿主会话，当前会话统筹批次，无需用户重复说明。创建会话遵守宿主授权要求；若缺少宿主强制要求的显式新建授权，先完成批次准备并说明所缺授权。已批准多篇输入时，先运行 `node scripts/v3/reading-batch-cli.mjs prepare --root <绝对库根> --manifest <清单路径>`。按返回的每篇 `startup_prompt` 在独立宿主会话读取运行记录，准备真实解析和科学输入，使用冻结 CLI 及参数启动；Codex 每篇使用独立聊天，Claude Code 每篇使用独立会话，创建动作遵循当前宿主的授权约束。批次准备只建运行记录与来源绑定，不派发科学角色。`status --root <绝对库根> --batch <批次ID>` 汇总短检查点、待决事项、队列位置及实际 Raw 补充来源；不以全量正文读取生成状态摘要。

每篇论文使用独立会话与 `runId`，读完按批准顺序逐篇发布。前一篇提交后，后一篇按最新代次重新准备及 dry-run；符合既有规则的差异保存派生批准后执行，超出规则时展示精确差异并等待重新批准。共享节点在渲染后变化时，由 Controller 从原 `publication_source` 调用 `deriveRebasedReadingFirstPublicationSource({source, vaultRoot})`，用派生来源重新准备发布，并展示记录和差异。原来源须保留，以便目标再次变化时重新派生。

变基沿用当前正文增补方式，保留人工修改，确定性校验论文科学正文与本篇知识内容；身份重映射只允许直接对应的链接目标变化。不重读、不派发模型、不增加审查轮次或调用额度。失败时按具体诊断处理，不手工拼接候选或编写 recipe。正式注册、应用仍依精确清单授权，恢复使用签名注册中保存的来源与变基段。单篇和多篇共用发布队列，保留原批准顺序和精确清单，逐篇重建及核验；批准先保存到各运行的 publication，消费锁或存活进程持有的发布锁被占用时等待，取得锁后自动继续。中断后核对真实事务和完成回执，已完成项不重复发布。官方入口不支持时报告具体错误，不另建临时驱动。详见[共享节点变基与队列](../../../../docs/apa-v3/reading-first-publication.md#并行阅读的共享节点变基)。

## Scoped continuation after a limit or candidate change

Read the session's `inspect-continuation` report before asking for an execution increase. Show the original state, unsettled observations, definite shortfall, translation reserve and whether the proposed chain contains a local recheck. Reconcile observed work through the original receipt before authorization. After approval, record `authorize-continuation` with the exact checkpoint and issue IDs. Repeated identical authorization is idempotent. Read legacy recovery records as evidence. Use the current review state and original model settings when recovering.

When the review is `review_unroutable`, preserve its original bytes. The Controller annotates IDs when unambiguous. Otherwise continue the original Verifier only for the missing route fields and charge the call. When the user requests a candidate edit, use `user-revision` and leave preview files intact. Route scientific changes through a local review within the existing allowance, or request explicit approval if the repair requires new calls, tasks, or a review round. For non-scientific changes, preserve quantities, common units, references and figure/table identifiers in corresponding text slots and run the deterministic checks against the reviewed baseline. If more calls are needed for a non-scientific change, show the option of separately approved baseline publication followed by manual Wiki editing. See the [session guide](../../../../docs/apa-v3/reading-session.md) for the events and payloads.
