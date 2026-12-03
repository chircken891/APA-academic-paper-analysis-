**APA 阅读角色的外部 API 接入**

本指引供当前宿主配置 OpenCode Go 阅读角色，也供后续按需接入其他服务时查阅。

**OpenCode Go 配置与角色能力**

满足下列启用条件后，助手用本次提供的凭据调用 `scripts/lib/apa-api-capabilities.mjs` 的 `discoverOpenCodeGoModels({apiKey})` 获取服务目录。保留返回的 `model_capabilities`，包括各模型的聊天工具能力、可调思考档位和图像输入声明。按当前服务和凭据的实际请求证据填写 `verified_efforts`，将调查结果保存到本次配置任务目录。生成页面时追加 `--external-api opencode-go --external-api-capabilities <目录结果文件>`。页面列出目录中支持聊天和工具调用的全部模型，按模型显示其档位。没有可调档位时省略该参数。账户对具体模型和档位的调用能力以实际推理请求为依据。

用户在“通过 API 执行”下为角色选择模型和档位。对于新的 OpenCode Go 选择，程序带入受管凭据引用。用户确认应用后，助手将已提供的密钥通过标准输入交给 `node scripts/setup/apa-api-credential-cli.mjs store --repo-root <库绝对路径>`，随后按现有配置操作应用并回读。Windows 使用当前用户的 DPAPI 加密，按服务与知识库路径将密文存于仓库外。已登记的同一密钥可复用，改用其他密钥时按用户确认的服务范围进行替换。旧配置继续使用其原有引用。

执行器从冻结指令启动，按所选模型的能力发送参数。Results 通过已绑定的 Python 和 fitz 读取获准原件，将指定页或图以图像消息交给模型，并写入资源清单。预检核对所选模型的图像输入能力和该路由实际读图、处理资源的证据。Translation 的专用工具按片段提交译稿和进度清单，中断后沿同一任务恢复。预检核对该路由的分段进度证据。

**何时进入接入流程**

首次启用或新增服务有两个条件。用户明确提供服务或端点以及可用凭据或其读取位置，同时明确要求通过该 API 设置全部或指定 APA 阅读角色，或要求开放角色选择。仅给出密钥、只测连通性、比较模型，以及环境中已存在凭据，都不足以启动角色配置。普通配置直接使用原入口。

接入实现后，已获准保存的配置可跨会话查看、在配置页修改、按明确范围去除或按既有边界导出。维护同一服务无需再次提供凭据，查看时不调用模型。新增或更换服务重新核对双条件。新运行使用获准的已保存选择，在途运行读取自己的冻结绑定。

**从选择服务到角色验收**

1. 核对已有授权，分别记录服务、角色范围、允许发送的材料、调用权限和预算。尚未选定的模型和参数留待用户选择。只读调查可先进行，无需模型调用额度。
2. 查阅该服务的官方接口说明，检查当前宿主可用工具，查明认证、模型标识、推理与输出参数、上下文限制、文件与图像输入、工具及续接方式。标明哪些能力已有现场证据，哪些仍待实测。优先复用现场可用的执行设施，说明所需改动及其消费者，再实现对应的配置与执行路径。
3. 经现有本地 HTML 页面由用户选择角色、模型和参数。助手管理凭据引用，展示目标与差异，按明确应用授权登记凭据、保存配置并回读。运行时由执行进程解析引用。明文密钥、认证头和含认证信息的 URL 均不得进入配置、页面操作的 `config_text`、指令、派发参数、账本、回执、归档、测试样例或公开导出。
4. 配置可独立保存。获得调用授权与预算后，冻结所选路由、实现、服务、模型和实际参数，使用合成材料通过同一派发及接收入口验证指定角色。已有有效授权沿用，缺少调用授权时记录模型验证为 `not_run`。分别记录连通性、能力验证和角色验收。
5. 真实论文阅读另需来源与阅读授权。为该运行创建自己的绑定，通过预检后派发，沿用既有渲染、科学审查与发布批准流程。

**配置与执行的工程入口**

以下为相对仓库根目录的文件。按所选 API 追踪实际调用方，实施时核对当前 checkout。

| 环节 | 现有入口及待接入位置 |
| --- | --- |
| 选择与预检 | 从 `scripts/apa-setup.mjs`、`scripts/setup/apa-setup-page.mjs` 和 `Templates/apa-setup/` 追踪页面选择、保存和维护。配置字段由 `Schema/config/apa-config.schema.json` 与 `scripts/lib/apa-config.mjs` 校验。核对 `scripts/lib/apa-host-capabilities.mjs` 和 `scripts/lib/reading-preflight.mjs` 的能力来源。原生角色使用宿主能力，API 角色使用所选接口与执行设施的证据，宿主模型列表不能裁决 API 模型可用性。 |
| 角色与冻结 | 核对 `scripts/apa-model-policy.mjs` 的 `APA_CONFIGURED_ROLES` 与 `scripts/v3/configured-reading.mjs` 的 `prepareConfiguredReading`。按角色绑定路由，未选角色沿用个人配置。范围涵盖六科学角色、两种 Writer 选项、Translation、Reading Editor 和 Independent Verifier。每篇仅运行原文语言 Writer。库内查询继续使用原有的 `models.query`。按实际接口校验参数，记录其映射、缺省或不支持状态。 |
| 派发与接收 | 科学角色通过 `scripts/v3/configured-reading.mjs`、`science-controller.mjs` 派发，写作与审查通过 `reading-first-runtime.mjs` 派发。核对同目录 `phase21-runner.mjs` 的派发包、`phase21-evaluation-driver.mjs` 的批准校验及 `reading-host-evidence.mjs` 的回执证据。原生路由使用 `current-session`。OpenCode Go 路由绑定实际 backend、endpoint 和获准材料，使用 [execute-external 会话入口](../../../../docs/apa-v3/reading-session.md)调用 `opencode-go-executor.mjs`，把执行器回执和角色产物交回对应阶段。 |
| 预算、恢复与分发 | 在 `scripts/v3/` 核对 `reading-execution-budget.mjs` 的执行预留与回执、`reading-batch.mjs` 的单篇绑定、`reading-runtime-snapshot.mjs` 的冻结以及 `reading-runtime-cleanup.mjs` 的回收与归档。将实际执行代码纳入快照及 `config/apa-public-files.json` 对应分发范围。 |

**用合成角色任务验证执行链**

每个角色使用独立上下文，按 assignment 读取材料并仅提交其 owned 产物。沿用 `instruction-path-1.0` 时，宿主派发消息只含冻结指令文件路径，执行设施核验指纹，实际传递允许的内容并记录模型收到的输入。Controller 负责统筹和登记，文件工具和原页读取归获派角色。Results 须验证选定 Python、fitz、资源交付及模型实际读图；Writer 与 Verifier 按合同读取科学模块，Translation 读取源稿、知识文件及进度清单并核验完整性。

回执分别标识本地可恢复任务、供应商请求 ID、请求与可观察模型身份、实际发送参数，以及请求关联的工具结果和产物。未知身份或参数效果按未知记录。`raw_result_text` 指向实际捕获的回执，按现有字节和哈希合同回读。转录、规范化或脱敏的材料须关联来源并注明处理方式。

分别核算角色任务数、宿主首次派发及续接次数、任务内部 HTTP 轮次及重试和 token 用量。验证前明确各层上限和对应关系，费用未知时如实记录。模拟发送前失败、明确限流、收到结果后中断、工具完成后中断和已发送但结果未知。恢复先核对任务标识、检查点、工具结果和已交付产物，按原预算和接口规则续接。请求结局未知且无法查询时保留未知，服务、模型与执行路径沿用冻结选择。

用合成凭据核对配置到归档及导出的完整路径，再按授权以指定 API 完成一次有材料读取、产物接收与必要恢复验证的真实角色任务。交付时分别报告实现、接口连通、角色验收和真实论文运行状态，附实际用量及限制。
