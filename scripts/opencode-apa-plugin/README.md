**OpenCode 的 APA 阅读会话权限**

版本 0.1.0。这个 V2 服务端插件从普通 OpenCode 会话进入 APA 阅读，按项目、会话和具体派发动作限制工具。项目内需要有 APA V3 工程、项目技能和已选择的本地阅读配置。库外兼容探针需要 OpenCode 后端、Python 3.12 或更新版本、Git 和 Node.js 24。

**全局安装**

默认按 OpenCode 用户全局安装一次，各知识库共用同一份插件。每次阅读仍使用当前知识库的项目技能、配置和运行记录。

1. 将本包目录（包含 `package.json`、`index.ts` 和同级模块）复制到 OpenCode 用户配置目录下的 `local-packages/apa-reading-session-permissions/`。默认用户配置目录为 `~/.config/opencode/`，Windows 对应 `%USERPROFILE%\.config\opencode\`。指定了自定义配置目录时使用实际目录。
2. 在同一用户配置目录的 `opencode.json` 或 `opencode.jsonc` 中，将 `"./local-packages/apa-reading-session-permissions"` 加入已有的 `plugins` 数组，保留其他设置。如需指定 Node 24，可用对象形式登记该目录，在 `options.nodePath` 填入可执行文件的绝对路径。从项目安装迁移时，只移除项目配置中指向本包的旧条目。参见[配置示例](examples/opencode.json)。
3. 使用桌面版自带的本机服务器时，打开「设置 → 扩展 → 插件」，查看全局列表中的 `apa-reading-session-permissions`。也可在知识库和库外目录分别运行 `opencode plugin list`，两处的来源都应指向同一用户目录。若 Windows 未将 CLI 加入 PATH，可从安装目录运行 `resources\opencode-cli.exe plugin list`。在知识库的普通新会话调用 `apa_status`，状态应为 `ordinary`。[OpenCode 插件与重载说明](https://opencode.ai/docs/plugins/)

需要停用时，从用户配置的 `plugins` 数组移除本插件条目。升级时更新同一用户目录的插件包，在 CLI 中重新核对加载结果。

**发起阅读**

在会话中选择本项目的 `academic-paper-analysis` 技能并提交文件路径，或直接输入「用 APA 分析 “D:\资料库\Clippings\样例 一.pdf”」。路径含空格时可加引号。上传 PDF 会显示保存后在新会话提供路径的提示。

`apa_status` 显示当前关联。`apa_step` 执行准备、创建、查询下一步、恢复和获准的控制操作。单篇额度可按「授权阅读 8 次任务，总调用 14 次」的形式单独回复，具体数字由本篇授权决定。到达暂停点后，在原会话看到提醒再回复「继续」。每篇保留自己的来源、解析回执和额度。分叉可查询回原会话的指引。

系统从当前项目配置找到解析器与运行目录。首次准备按文件指纹匹配来源，启动配置中的 MinerU 后把任务引用保存到 `.tmp/opencode-apa-prepare/<runId>/`。重新打开会话会查询同一解析任务。若原进程异常退出，检查该目录中的请求和回执。角色材料来自冻结的 assignment，子会话通过 `apa_reading_role` 核对原页、裁图或更新翻译进度。主会话通过对应的角色操作接收原派发回执和登记的角色产物。

权限作用于本项目的 OpenCode 工具调用。宿主原有显式拒绝仍生效。独立启动的程序、用户自行执行的命令及其他服务端插件自己的代码各自使用其执行环境。正式发布继续使用 APA 的独立授权流程。

采用宿主原生模型映射（`host-api`）时，按实际角色回复，例如「授权宿主角色 evidence 读取本篇已登记材料」。插件核对宿主模型及档位清单，或核对唯一的具名子代理映射，再把角色及本篇来源路径交给 APA 冻结。当前服务的连接取自实际会话。其他服务需要已核对的宿主连接依据，可随固定 SHA-256 的能力回执在 `host_services` 下按 provider ID 登记。宿主回执缺少实际推理模型标识时，运行保持 `unknown`。

同时提交多篇路径时，用 `batch-prepare` 准备各篇，用 `batch-status` 查询批次。发起单篇带附件的路径阅读时，在请求中明确写「主文」和「补充材料」，先列主文路径。批次每篇的独立会话可输入「用 APA 阅读批次 <批次 ID> 第 1 篇」关联相应成员。

配置选择 OpenCode Go 时，本篇还须分别确认允许向该服务发送材料的角色和调用额度。示例回复为「授权 OpenCode Go 角色 evidence,results，最多 2 项任务，每项 3 次请求，每次 2048 tokens」。角色列表须与该篇实际启用的外部角色相符。若已有实测能力回执，可在插件选项的 `externalEvidence` 指定项目内 `Eval/engineering/` 下的回执路径和 SHA-256。运行在预检时按服务、模型、档位、凭据变量名和需要的能力核对证据。

**复验与升级**

在本目录运行 `npm test` 检查插件逻辑。要在完整 APA 工程内一并运行准备与双语交接联调，将 `APA_PREPARATION_TEST_CHECKOUT` 设为工程绝对路径，并设置 `APA_BILINGUAL_PLUGIN_TEST=1`。运行下列兼容探针时，分别指定已有的目标后端可执行文件。它会创建库外临时项目、虚构原件与回环模型服务，并把逐项宿主回执写入指定文件。

~~~powershell
python -B compat/probe.py --host "C:\测试宿主\2.4.2\opencode.exe" --host "C:\测试宿主\2.4.3\opencode-cli.exe" --report "$env:TEMP\apa-opencode-compat.json"
~~~

比较结果时先确认每个宿主的版本、插件包指纹与用例，再核对宿主消息、工具状态和文件前后内容。部署时固定经过验证的包版本或 Git 提交。变更前保留当前启用条目，便于切回原版本。服务端包结构见 [OpenCode 服务端插件文档](https://opencode.ai/docs/build/plugins/)。

在已有完整 APA 工程、Node 依赖及本地 MinerU 的机器上，`test/host_pipeline.py` 还可生成一页带图的虚构 PDF，实际启动解析器和原生 Evidence 会话。通过 `--host`、`--checkout`、`--runtime` 和 `--report` 分别指定后端可执行文件、工程根目录、MinerU 环境目录与报告位置。该试验使用程序化回环模型，并在报告的 `fixture_root` 保留原始解析和宿主记录。
