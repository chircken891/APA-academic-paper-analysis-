**OpenCode 的 APA 阅读会话权限**

源代码版本 0.1.18。这个 V2 服务端插件从普通 OpenCode 会话进入 APA 阅读，按项目、会话和具体派发动作限制工具。项目内需要有 APA V3 工程、项目技能和已选择的本地阅读配置。库外兼容探针需要 OpenCode 后端、Python 3.12 或更新版本、Git 和 Node.js 24。

Translation 登记段落进度时，插件核对原稿在应用小节内使用的知识节点链接。缺链会返回小节和目标节点，供译者在锁定前修正。运行显示 `READING_TRANSLATION_RESULT_REQUIRED` 时，主会话调用 `collect` 验收。若返回 `READING_TRANSLATION_FINALIZE_REQUIRED`，请沿原 Translation 句柄续接。译者可用 `describe-assignment` 查看本次允许的补链操作。旧运行时锁定缺链段落时，插件报告具体冲突。

插件更新后，待会话空闲再重启 OpenCode 后端，然后打开原主会话继续。运行和已派发的角色绑定在原主会话，新建会话输入同一运行号无法接管。

**全局安装**

默认按 OpenCode 用户全局安装一次，各知识库共用同一份插件。每次阅读仍使用当前知识库的项目技能、配置和运行记录。

1. 将本包目录（包含 `package.json`、`index.ts` 和同级模块）复制到 OpenCode 用户配置目录下的 `local-packages/apa-reading-session-permissions/`。默认用户配置目录为 `~/.config/opencode/`，Windows 对应 `%USERPROFILE%\.config\opencode\`。指定了自定义配置目录时使用实际目录。
2. 在同一用户配置目录的 `opencode.json` 或 `opencode.jsonc` 中，将 `"./local-packages/apa-reading-session-permissions"` 加入已有的 `plugins` 数组，保留其他设置。如需指定 Node 24，可用对象形式登记该目录，在 `options.nodePath` 填入可执行文件的绝对路径。从项目安装迁移时，只移除项目配置中指向本包的旧条目。参见[配置示例](examples/opencode.json)。
3. 使用桌面版自带的本机服务器时，打开「设置 → 扩展 → 插件」，查看全局列表中的 `apa-reading-session-permissions`。也可在知识库和库外目录分别运行 `opencode plugin list`，两处的来源都应指向同一用户目录。若 Windows 未将 CLI 加入 PATH，可从安装目录运行 `resources\opencode-cli.exe plugin list`。在知识库的普通新会话调用 `apa_status`，状态应为 `ordinary`。[OpenCode 插件与重载说明](https://opencode.ai/docs/plugins/)

需要停用时，从用户配置的 `plugins` 数组移除本插件条目。升级时更新同一用户目录的插件包，在 CLI 中重新核对加载结果。

在原会话调用 `apa_status` 并传 `{"plugin_evidence":true}`，可查看加载实例编号及加载代码声明的版本。结果逐文件列出模块初始化时的磁盘指纹和当前磁盘指纹。宿主未提供已加载模块的字节时记为 `unknown`。替换磁盘文件后，原实例编号和版本声明保持原值。部署核对时同时查看新实例编号和实际文件指纹。

隔离打包可从项目根用 `npm pack ./scripts/opencode-apa-plugin --ignore-scripts --pack-destination <隔离目录>` 生成归档，再在该目录解包。用 `package-evidence.mjs` 的 `inspectPackageFiles` 分别读取源包、解包目录和配置实际指向的目录，`comparePackageFiles` 列出缺件及哈希差异。冻结运行另以其已校验的运行清单确定代码，按相对路径比较 `scripts/opencode-apa-plugin/` 文件和 1.4 所需的核心入口。

**发起阅读**

可在会话中选择本项目的 `academic-paper-analysis` 技能，也可直接输入「用 APA 分析 “Clippings/日常积累/20261211”」。支持目录或单独文件，含空格的路径可加引号。上传 PDF 会提示保存后在新会话提供路径。

`apa_status` 显示当前关联。`apa_step` 执行准备、创建、查询下一步和恢复。可以在首条请求的 PDF 路径后另起一行写「授权阅读 12 次任务，总调用 96 次」，也可以在原会话单独回复。批量阅读使用「授权每篇阅读」。插件将任务数和总调用数都视作上限。六个科学角色计入总调用，其余任务按所选模式取可用额度。例如，总调用为 96 次时，启用 Reading Editor 最多安排 8 次后续任务，普通模式最多 6 次。只写「授权阅读总调用 96 次」时，由 APA 按所选模式推导任务数。

OpenCode 后端及插件持续运行时，可在等待解析期间结束回复。单篇完成或全批结束后，只向原会话投递一次合成事件。原会话核验产物与语言，遇到缺少授权、语言歧义或阶段暂停时等待真实用户回复。通知不授予权限。查询只读，禁止用模型轮询。宿主中断或投递未确认时，重新进入后沿原任务用 `next` 或 `resume` 恢复。

本库配置指定解析器与运行目录。新单篇在 `control/reading-intake.json` 保存来源与原批准。逐篇检查 `control/preparse/<尝试号>/` 下的请求、回执、结果和交接记录。角色材料来自冻结的 assignment，子会话通过 `apa_reading_role` 核对原页、裁图或更新翻译进度。主会话接收派发回执和已登记产物。

子代理先用 `apa_reading_role` 的 `describe-assignment` 查看任务说明、参考文件、来源 ID 和指定输出路径。读取任务说明时可直接调用 `read-assignment`，读取其他材料时传入清单中的路径。长材料会返回 `next` 和 `next_column`，把两者分别作为下一次的 `offset` 和 `column` 即可接着读。对冻结为 `reading-revision-1.3` 的任务，按任务说明将草稿保存到指定路径，首稿按角色入口创建。修订用 `submit-output` 及当前基线指纹，Writer 传 `section_updates` 或 `field_updates`，Translation 传 `fragment`，Editor 和补核按已分配字段提交。工具按实际差异和唯一证据补齐可确定的声明，归属不明时补交对应判断。结束前调用 `check-output`，收到 `ready-for-collection` 后由主会话独立收件。旧任务继续使用冻结版本的提交规则。

新运行在 Methods 和 Results 均接收后、首次整体审查前暂停，逐篇等待原会话回复“继续”。遇到 `APA_ROLE_NO_PROGRESS` 时先查错误字段、可选值及当前版本，在原任务纠正。旧运行与已准备批次保留冻结合同。

Review 用 `material_offset` 继续读取任务目录，用 `material_id` 和 `reason` 读取材料。定点补读同时核对 `review_receipt_fingerprint`、`issue_id`、`target_id`。续页沿用内容指纹。知识检索用 `search-knowledge`，按登记路径与指纹用 `read-knowledge` 核对定义和应用。新协议下，Review 对同一知识页使用 `query="paper-applications"` 列出关联的已登记原文。目录续页将 `applications_sha256` 填入 `application_sha256`。读取单篇时，保留知识页路径与指纹，另传 `application_path` 和该篇的 `application_sha256`。Review 用 `compare-knowledge` 按 `knowledge_id` 查看各候选，续页提交返回的 `next_offset` 作为 `offset`，同时提交 `sha256`。原页仅在已授范围内读取。

权限作用于本项目的 OpenCode 工具调用。宿主原有显式拒绝仍生效。独立启动的程序、用户自行执行的命令及其他服务端插件自己的代码各自使用其执行环境。正式发布继续使用 APA 的独立授权流程。

原生子任务遇到连接中断后，主会话可用 `next` 核对 OpenCode 已保存的工具回执、原子会话和指定输出。若子任务已经结束且尚缺产物，沿已登记的原句柄续写，按实际执行计入本篇预算。只有匹配原动作的宿主记录才能用于确认这次派发。若旧运行时恢复大量历史检查点时内存耗尽，可用 `inspect-rebind` 单独核对当前检查点与已登记的修复证据。

采用宿主原生模型映射（`host-api`）时，按实际角色回复，例如「授权宿主角色 evidence 读取本篇已登记材料」。插件核对宿主模型及档位清单，或核对唯一的具名子代理映射，再把角色及本篇来源路径交给 APA 冻结。当前服务的连接取自实际会话。其他服务需要已核对的宿主连接依据，可随固定 SHA-256 的能力回执在 `host_services` 下按 provider ID 登记。宿主回执缺少实际推理模型标识时，运行保持 `unknown`。

可以一次粘贴多份 PDF 的绝对路径，顺序不限。主会话用 `apa_status` 查询下一步。未指定归属时，先用 `inspect-sources` 查看各份首页的开头文字。出现 `next_offset` 时继续读取。主会话按题名、作者、DOI 和补充材料标识判断归属，用 `group-sources` 提交每篇主文编号、附件编号及组内共有的题名或 DOI。插件按原消息中的编号核对，材料归属不明确时再询问用户。单篇也可用 `inspect-sources` 预读。

单篇调用 `prepare`，多篇调用 `batch-prepare`，一次“授权每篇阅读”可覆盖整批，各篇分别记账。按用户指定的文件路径或本库 `Clippings/` 目录发现来源。目录只取当前层普通 PDF，显式 DOCX 补件另列。先按路径、长度和 SHA-256 核对登记，再按用户归属或材料中的题名、作者、DOI 与补件标识分组，最后核对论文身份。只对未决项提问，可排除材料、确认共用附件或只处理已确认的论文。零篇停止，一篇留在原会话。多篇由发起会话统一解析，全部成员核验通过、明确失败或获准终止后，仅为已通过且授权齐备的成员新开独立会话。保留每篇原始批准、预算、运行编号和共享代码快照。成员以 `claim` 认领本篇，`association.status` 为 `claimed` 时沿原会话继续。未知投递先核对原会话和消息。

配置选择 OpenCode Go 时，本篇还须分别确认允许向该服务发送材料的角色和调用额度。示例回复为「授权 OpenCode Go 角色 evidence,results，最多 2 项任务，每项 3 次请求，每次 2048 tokens」。角色列表须与该篇实际启用的外部角色相符。若已有实测能力回执，可在插件选项的 `externalEvidence` 指定项目内 `Eval/engineering/` 下的回执路径和 SHA-256。运行在预检时按服务、模型、档位、凭据变量名和需要的能力核对证据。

审查留下实质问题后，主会话调用 `apa_step next`，或用 `inspect-continuation` 单独查看。控制器根据当前回执列出问题、来源页、剩余动作、当前用量和额度。需要增额时，先展示最低与建议总上限及建议值包含的翻译修正余量。用户在原会话回复正整数或「总上限 N」，主会话重新调用 `inspect-continuation` 生成精确提案。用户回复该提案返回的 `approval_reply` 后，调用 `authorize-continuation` 登记。已登记的批准可在原会话重读，同一批准只记一次。

`next` 返回 `review-scope` 时，先按回执接收待验收结果。若可从原意见和目录明确定位，在原会话调用 `apa_step annotate-review-scope`，传入 `annotations:[{issue_id,fields:{repair_scope}}]`，只提交 `routing.gaps` 所列的缺失范围及目录中确切的 ID。控制器保存独立注记，保留原审查。补注计 0 次模型调用，登记后调用 `next`。确需沿原 Verifier 句柄续接且原额度已用完时，用 `inspect-continuation` 的 `resume_verifier: true` 启动选额。登记增额后沿工具返回的 `original_action_id` 续接。

主会话收到 `action_arguments` 或 `response` 时，向 `apa_step` 传入其中返回的操作和引用。按 `next_offset` 传入下一页的 `offset`，将所有 `json_chunk` 拼接后解析一次。派发时使用读回的原参数。展示续接提案前先读完提案范围，再使用工具返回的同一句批准语句。角色接收结果可凭原回执引用再次读取。

单篇阅读完成后，`prepare-publication` 展示新增、增补和覆盖的文件数、审查哈希及输出清单哈希。`unresolved_minor_issues` 列出待修轻微错误的位置、责任方及影响。回执分页时，先用 `read-response` 读完整份清单并向用户逐项展示。用户看过清单并在原会话回复「发布」后，调用 `approve`。如果用户先回复「发布」，首次 `approve` 会展示清单。有待修轻微错误时，等待用户看过披露后回复。清单没有待修错误时可在同一轮继续。发布结果保留相同的待修记录。等待发布锁期间中断时，从原会话再次调用 `approve`。若返回 `awaiting_reapproval`，先展示差异与新清单，再取得新批准。

译者用 `describe-assignment` 查看当前动作。主会话 `collect` 返回可恢复的最终拒收时，按回执中的原动作 ID 续接。缺知识链接时用 `restore-translation-link` 指定段内原词。补核落点有误时用 `restore-translation-enrichment` 提交对应 `gap_id` 和获准的译文小节标题，再由主会话收件。

已有修订授权中的 Editor 稿若被拒收，`collect` 返回对应字段。控制器仍提供编辑重试时，主会话调用 `next` 获取原角色续接动作，按原参数派发。编辑稿通过后继续渲染和已授权的局部复核。

修订中的 Reading Editor 改到审查范围以外时，`collect` 会报告拒收原因。若已批准的修订和局部复核仍有执行额度，调用 `next` 会让原 Editor 按字段说明重交；原稿和拒收回执各自保留。验收通过后，控制器重新渲染双语候选，再交给局部 Verifier。

旧运行需要应用工程修复时，控制器可使用工程验收时登记到 `Eval/engineering/runtime-rebind-tests/<目标运行时哈希>.json` 的证据。登记包含 `runtime_fingerprint` 和 `test_evidence`，每个测试文件都附路径、字节数和 SHA-256。插件按当前检查点生成重绑提案，核对登记证据后直接给出批准语句。需要检查指定提案时，也可为 `apa_step inspect-rebind` 传入 `proposal_path`，指定本项目 `Eval/engineering/` 下的重绑提案 JSON。插件逐项核对检查点、运行时差异和测试文件指纹，然后给出本次「批准重绑」使用的哈希。若用户已经核对提案，也可以在原会话用一条消息发送「批准重绑 <提案哈希> Eval/engineering/<目录>/rebind-proposal.json」，由 `rebind` 读取该提案、验证同一批证据并执行。

**复验与升级**

在本目录运行 `npm test` 检查插件逻辑。要在完整 APA 工程内一并运行准备与双语交接联调，将 `APA_PREPARATION_TEST_CHECKOUT` 设为工程绝对路径，并设置 `APA_BILINGUAL_PLUGIN_TEST=1`。运行下列兼容探针时，分别指定已有的目标后端可执行文件。它会创建库外临时项目、虚构原件与回环模型服务，并把逐项宿主回执写入指定文件。

~~~powershell
python -B compat/probe.py --host "C:\测试宿主\2.4.2\opencode.exe" --host "C:\测试宿主\2.4.3\opencode-cli.exe" --report "$env:TEMP\apa-opencode-compat.json"
~~~

比较结果时先确认每个宿主的版本、插件包指纹与用例，再核对宿主消息、工具状态和文件前后内容。部署时固定经过验证的包版本或 Git 提交。变更前保留当前启用条目，便于切回原版本。服务端包结构见 [OpenCode 服务端插件文档](https://opencode.ai/docs/build/plugins/)。

在已有完整 APA 工程、Node 依赖及本地 MinerU 的机器上，`test/host_pipeline.py` 还可生成一页带图的虚构 PDF，实际启动解析器和原生 Evidence 会话。通过 `--host`、`--checkout`、`--runtime` 和 `--report` 分别指定后端可执行文件、工程根目录、MinerU 环境目录与报告位置。该试验使用程序化回环模型，并在报告的 `fixture_root` 保留原始解析和宿主记录。

**角色定点提交与批次状态**

新 2.4 绑定的 Results 可在同一 assignment 中调用 `result-module-status` 查当前版本及缺失模块，用 `submit-result-module` 按 ID 保存，再用 `assemble-results` 组装。复核原页时可在 `read-page` 指定获准的页，单独使用 `dpi` 调整整页精度，裁剪时提供 `bbox`。每次渲染最多 8,000,000 像素。Writer 与 Editor 用 `submit-output` 提交指定字段，后一次提交沿用前次回执中的底稿指纹。Translation 按分段清单提交，最后由主会话收件。

冻结为 `reading-revision-1.4` 的审查任务用 `describe-assignment` 查看必须核对的对象与可读材料。分别沿 `next_checklist_offset`、`next_material_offset` 续页，随后用材料 ID 或目标 ID 读取对应内容。用 `check-output` 核对证据与草稿，按 `read-diagnostic` 读完整的诊断。主会话以控制器收件结果为准。

1.4 Writer 在 `describe-assignment` 查看 `writer_revision.knowledge_ids`。带 `knowledge_id` 可查一个知识目标的直接指派、适用的审查问题及要求引用。按该 ID 读取工作稿片段时，续读沿用 `content_fingerprint`。需要增补同一问题的遗漏位置时，Writer、Editor 或主会话用 `inspect-repair-scope` 查看基线，再提交 `amend-repair-scope`。控制器核对归属、授权和关联后更新范围。旧合同按原有工具和权限恢复。

也可以用“第一篇”“第二篇”分组，分别标注“主文”和“补充材料”，附件可以在主文之前列出。成员创建或认领中断时，在原统筹会话重查批次状态。用 `batch-status` 的 `offset` 接续上一页返回的 `next_offset`。每篇使用自己主会话中的发布批准。
