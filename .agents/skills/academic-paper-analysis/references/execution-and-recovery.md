# 会话执行与恢复

## 新运行

先按下文的来源与解析流程冻结运行。认领成功后，将回执和当前宿主证据交给 [reading-session](../../../../scripts/v3/reading-session.mjs)。配置就绪后仍需通过本次独立的 `reading_preflight`。

`createReadingSession(options)` 创建会话，`nextReadingAction(session)` 返回下一动作，`recordReadingEvent(session,event)` 保存真实事件。入口封装已有科学 Controller 和阅读运行时，主代理按各动作冻结的执行路由调用宿主工具或本地执行器。逐项 API 和输入示例见[会话接口说明](../../../../docs/apa-v3/reading-session.md)。

新会话固定在内容寻址的代码快照上，命令行入口按运行绑定选择快照进程；显式库根继续决定配置、来源、候选与运行记录的位置。库内脚本修改后继续使用原快照。修复需要通过 `rebind` 批准事件绑定新旧指纹、运行与检查点、相关测试证据，再以新进程恢复；一份批准可明确列出多个运行。旧绑定继续使用原运行时漂移检查。

新建单篇和批量会话统一冻结 `configured-reading-2.4`。启用编辑时采用 `reading-editor-1.5`。已有 2.2／2.3／2.4 运行及已准备批次沿原绑定版本、模型、预算和快照恢复。候选恢复时按已接受材料重算两语 Canvas 并核对字节。已提交论文的导图更新从现有登记材料准备 `map-refresh` 清单，按维护入口批准、写入或恢复。 [发布与维护](../../../../docs/apa-v3/reading-first-publication.md)

发布成功或用户明确关闭运行后，流程归档宿主原始证据，保存终态与回收记录，再释放快照引用。自动删除只覆盖本流程登记的无在途引用快照及 `.tmp/` 内运行文件；候选、句柄或回传仍有当前消费者时保留。`completed_with_limits` 仍可申请续接，只有明确决定不再续接后才触发终态回收。

| 动作 | 主代理操作 |
| --- | --- |
| dispatch | 按冻结工具与参数创建宿主原生角色，登记真实句柄；旧执行器动作 `apa.opencode-go.execute` 使用原运行根及动作 ID 调用 `execute-external`。 |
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

重复事件复用原处理结果，冲突事件保留原证据并核对。已有宿主派发意图而回传未知时，沿原宿主句柄和真实回传核对。需要同一父会话续接时，回到登记的父会话。直接执行动作使用同一运行根和 `action_id` 再调用 `execute-external`。已发送而结果未知的请求保持待核对。检查点提交成功、定位指针滞后时按预登记控制槽与有效收据恢复。见[命令行会话与回执](../../../../docs/apa-v3/reading-session.md#命令行会话与回执)。

保留原来源、模型、服务、请求和调用计数。运行不设时间限制，只受调用次数限制；旧绑定中的 `deadline` 仅作历史记录、不再执行，曾因“过期”关闭的旧运行可在剩余额度内继续。额度耗尽后续接须另行批准新的调用额度。`max_calls` 是任务数量上限，补缺任务不计入阅读任务数量；`max_total_calls` 计入全部首次派发及原句柄续接的实际执行，并为后续步骤预留额度，`host_update`、查询和等待不计入。保留 `prior_calls=6` 科学任务基线，科学续接次数另账传递。有限控制槽耗尽前返回 `CONTROL_CHECKPOINT_CAPACITY`，这表示本地控制记录需要处理，不改变模型预算。历史运行已提交，不再续接；非现行版本的绑定会以 `READING_BINDING_RETIRED` 拒绝。

部分宿主（如 DSH）派发后先返回激活通知，如 `{"kind":"activation","subagentId":"…"}`，真实结果稍后才到。把这第一次返回原样记录为 `host_observation`（`result_handle` 从中提取句柄），随后按 `wait` 动作等待；真实结果到达后记录为 `host_update`，再记录 `result`，原 observation 保持不变。运行中存在结果未知或待定的已派发任务时，不为同一论文启动新运行，先 `reconcile`。

## 修复

新 Verifier 实质问题通过 repair_owner 和 repair_scope 定位。Editor 修订从首次整体审查的不可变基线出发，仅修改关联章节、知识、图或明确指定的导图；其余内容、顺序、身份保留。原文修复经 Translation 同步，所有责任环节完成后才使用原有一次局部复核。

新补缺会话的 science 问题先完成已授权补缺，再修原文稿及译稿；仅译稿的 writer 问题保持单语修订。后期补缺与完整修订链在派发前共同检查原总预算，缺少额度或后期任务时保存 `completed_with_limits`。已写入但未接收的补缺快照在恢复时返回 `reconcile`，核对原任务后沿原事件接收，不自动登记或重派。

越界修订、无效范围或未定位实质问题保存为 `completed_with_limits`，保留实际回传和拒绝原因，已用调用照计，不自动重派，也不发出未执行的 review-r2。缺少已保存终态时只能报告待恢复，不能宣称终态已经持久化。

## Controller 统筹边界

Controller 负责统筹、派发、状态与产物登记及确定性校验。所有 APA 阅读都允许 Controller 按需预读用户提供路径的 PDF 正文、页面和图表，包括等待 MinerU 期间。多文件输入先按用户明确的归属分组，未标明归属时查看内容，结合题名、作者、DOI 和补充材料标识核对关系。仅对仍有歧义的文件询问用户，确认后按论文派发。正式解析沿用原 MinerU 任务，科学核验由既有责任角色在原预算内完成。

## Controller context budget

按动作读取字段白名单的短摘要，最多 8192 UTF-8 字节和 8 个引用；更多信息沿完整状态文件按需查阅。常态不整读正文、角色包或规则源码，具体错误按定位读取。版本化角色请求提供完整规则，科学交接继续按 science-index 的索引读取方式消费证据。新翻译通过文件引用按需读取，进度清单锁定完成片段，续接只处理剩余 ID；清单不能替代完整性验收，既有镜像校验仍须执行。

所有桌面应用的电脑控制均须用户明确授权，包括启动、点击、截图及 Obsidian CLI `screenshot`、`eval` 等原生观察；Controller 和获派科学角色可用文件工具检查原 PDF 图。原生展示 `not_run` 不阻断交付或发布准备。实际启动、截图和点击与验收状态分开记录，信息不足标记 `unknown`。工作规则不构成宿主硬性拒绝，宿主权限配置另需授权。

#For a 1.4 revision with a missing location, inspect the original action and submit an `amend-repair-scope` event. Resume from the saved scope and draft. If feedback has already been consumed for the same rejection and scope, inspect the exact diagnostics and targets before another continuation.

## Stage compaction reminders

新建单篇及新准备的批次冻结 `boundary-reminders-4.0`。Methods 与 Results 均已接收后、首次整体审查前，宿主展示返回的提醒与可复制提示词，然后结束本轮。用户在原会话回复“继续”后，Controller 将真实回复与提示中的 `run_id`、`boundary_id`、`pause_id` 一同交给持久 API 或 CLI。重启后可用 `inspect-pause --run-root <运行目录>` 读取当前暂停和阻塞原因。预检失败或待核对的宿主动作按原入口处理。

普通宿主以 `mode:'relayed'` 转达，附可得的宿主会话标识和消息引用，身份记为未经独立核验。宿主有可回查的 Codex 消息记录时，用 `mode:'host-record'` 指向原记录、提醒行及用户回复行。字段和命令见[会话合同](../../../../docs/apa-v3/reading-session.md#命令行会话与回执)。3.0 继续在四个边界核对暂停身份。2.0 旧单篇及已准备的批次按原快照继续，支持 `explicit-boundary-ack-1.0` 的旧 CLI 在收到回复后使用 `--ack-compaction-boundary <边界>`。

提示词包含可用的运行与论文身份、原预算、来源及产物引用、检查点和绑定路径等续接元数据，并要求压缩时保留已完成阶段、下一步、科学结论和证据、关键限制、待决事项及真实任务句柄；完整角色模型策略按需从绑定路径回读。未知字段标明未知，不塞入原文及角色全文。首次保留研究设计、证据、方法、数值、比较条件和分歧。第二次保留双语候选、图表、Canvas、知识对照、指纹与审查范围。提示词由已有状态生成，不增加模型调用。等待不消耗调用，也不使任何额度失效。

## 底层接口和历史绑定

单独调试角色、低层 owned 产物及核对历史收据采用[底层 Controller 参考](controller-apis.md)。新功能使用会话入口，实际协议以版本化绑定及源码接口为准。

新原生角色、修订和补缺任务绑定 `dispatch_message_profile:'instruction-path-1.0'` 后，宿主消息只含冻结的指令文件路径。消息首尾空白可忽略，其余部分与该路径完全相等。模型、推理强度、任务名和独立上下文参数保持严格匹配，控制器在观察和接收时核验指令文件指纹。原生角色沿原句柄续接时，使用已冻结的续接消息、目标句柄和进度合同。Go 执行器从冻结请求读取指令文件。旧绑定保持原消息校验规则。

## 多会话并行阅读

按用户指定的文件路径或本库 `Clippings/` 目录发现来源。目录只取当前层普通 PDF，显式 DOCX 补件另列。先按路径、长度和 SHA-256 核对登记，再按用户归属或材料中的题名、作者、DOI 与补件标识分组，最后核对论文身份。只对未决项提问，可排除材料、确认共用附件或只处理已确认的论文。零篇停止，一篇留在原会话。多篇由发起会话统一解析，全部成员核验通过、明确失败或获准终止后，仅为已通过且授权齐备的成员新开独立会话。保留每篇原始批准、预算、运行编号和共享代码快照。

OpenCode 后端及插件持续运行时，可在等待解析期间结束回复。单篇完成或全批结束后，只向原会话投递一次合成事件。原会话核验产物与语言，遇到缺少授权、语言歧义或阶段暂停时等待真实用户回复。通知不授予权限。查询只读，禁止用模型轮询。宿主中断或投递未确认时，重新进入后沿原任务用 `next` 或 `resume` 恢复。

新运行按[接口说明](../../../../docs/apa-v3/reading-session.md)执行。批次准备仅冻结记录，发起会话执行 `start`，再以 `next` 核验。各成员以 `claim` 返回的科学输入、原预算和实际宿主证据进入 `create`。旧批次按原快照恢复。

每篇论文使用独立会话与 `runId`，读完按批准顺序逐篇发布。前一篇提交后，后一篇按最新代次重新准备及 dry-run；符合既有规则的差异保存派生批准后执行，超出规则时展示精确差异并等待重新批准。共享节点在渲染后变化时，由 Controller 从原 `publication_source` 调用 `deriveRebasedReadingFirstPublicationSource({source, vaultRoot})`，用派生来源重新准备发布，并展示记录和差异。原来源须保留，以便目标再次变化时重新派生。

变基沿用当前正文增补方式，保留人工修改，确定性校验论文科学正文与本篇知识内容；身份重映射只允许直接对应的链接目标变化。不重读、不派发模型、不增加审查轮次或调用额度。失败时按具体诊断处理，不手工拼接候选或编写 recipe。正式注册、应用仍依精确清单授权，恢复使用签名注册中保存的来源与变基段。单篇和多篇共用发布队列，保留原批准顺序和精确清单，逐篇重建及核验；批准先保存到各运行的 publication，消费锁或存活进程持有的发布锁被占用时等待，取得锁后自动继续。中断后核对真实事务和完成回执，已完成项不重复发布。官方入口不支持时报告具体错误，不另建临时驱动。详见[共享节点变基与队列](../../../../docs/apa-v3/reading-first-publication.md#并行阅读的共享节点变基)。

## Scoped continuation after a limit or candidate change

Read the session's `inspect-continuation` report before asking for an execution increase. Show the original state, unsettled observations, definite shortfall, translation reserve and whether the proposed chain contains a local recheck. Reconcile observed work through the original receipt before authorization. After approval, record `authorize-continuation` with the exact checkpoint and issue IDs. Repeated identical authorization is idempotent. Read legacy recovery records as evidence. Use the current review state and original model settings when recovering.

When the review is `review_unroutable`, preserve its original bytes. The Controller annotates IDs when unambiguous. Otherwise continue the original Verifier only for the missing route fields and charge the call. When the user requests a candidate edit, use `user-revision` and leave preview files intact. Route scientific changes through a local review within the existing allowance, or request explicit approval if the repair requires new calls, tasks, or a review round. For non-scientific changes, preserve quantities, common units, references and figure/table identifiers in corresponding text slots and run the deterministic checks against the reviewed baseline. If more calls are needed for a non-scientific change, show the option of separately approved baseline publication followed by manual Wiki editing. See the [session guide](../../../../docs/apa-v3/reading-session.md) for the events and payloads.
