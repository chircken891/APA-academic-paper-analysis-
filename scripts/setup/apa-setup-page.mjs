import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { APA_EXTERNAL_API_OPTION, APA_SETUP_COMPANION_SKILLS, hasSavedExternalApi, savedRoleApiProviders } from '../lib/apa-config.mjs';
import { APA_MANAGED_OPENCODE_GO } from '../lib/apa-api-credential.mjs';
import { inspectHostRoleModelRoutes, resolveHostRoleModelRoute } from '../lib/apa-host-role-model.mjs';

const assets = new URL('../../Templates/apa-setup/', import.meta.url);
const jsonForHtml = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function renderApaSetupPage({ snapshot, inspection = null, queryInspection = null, hostProfile = null, repoRoot = process.cwd(), externalApiCapabilities, hostApiProvider }) {
  const css = fs.readFileSync(new URL('page.css', assets), 'utf8');
  const script = fs.readFileSync(new URL('page.js', assets), 'utf8').replace(/^export /gm, '');
  const companionRoot = path.resolve(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'skills');
  const setupDefaults = { skillPaths: Object.fromEntries([...APA_SETUP_COMPANION_SKILLS, 'nature-shared'].map(name => [name, path.join(companionRoot, name, 'SKILL.md')])) };
  const { provider, modelPattern, effortPattern, credentialEnvPattern } = APA_EXTERNAL_API_OPTION;
  const confirmed = externalApiCapabilities?.provider === provider && externalApiCapabilities.accountCatalogConfirmed === true
    ? externalApiCapabilities
    : undefined;
  const catalog = confirmed?.models ?? [];
  const models = catalog.map(({ id, efforts, imageInput, reasoningSupported }) => ({
    id,
    efforts: efforts.filter(({ status }) => ['observed', 'declared'].includes(status)).map(({ value, status }) => ({ value, status })),
    ...(typeof imageInput === 'boolean' ? { imageInput } : {}),
    ...(typeof reasoningSupported === 'boolean' ? { reasoningSupported } : {})
  }));
  if (models.length || hasSavedExternalApi(snapshot.config)) {
    setupDefaults.externalApi = {
      provider, modelPattern, effortPattern, credentialEnvPattern, models,
      ...(confirmed?.roleLimits ? { roleLimits: confirmed.roleLimits } : {}),
      ...(models.length ? { credential_env: APA_MANAGED_OPENCODE_GO } : {})
    };
  }
  const providers = [...new Set([...savedRoleApiProviders(snapshot.config), ...(hostApiProvider ? [hostApiProvider] : [])])];
  if (providers.length) {
    const detected = hostProfile?.dispatch ? { name: hostProfile.host, dispatch: hostProfile.dispatch } : null;
    const candidates = inspectHostRoleModelRoutes(hostProfile, detected).filter(item => providers.includes(item.provider));
    const missing = providers.filter(selected => !candidates.some(candidate => candidate.provider === selected)).map(selected => ({
      provider: selected,
      reason: detected ? resolveHostRoleModelRoute(hostProfile, detected, { provider: selected }).reason : '缺少可核对的宿主派发声明。'
    }));
    setupDefaults.hostApi = { candidates, missing };
  }
  const pageProfile = hostProfile ? { ...hostProfile } : null;
  if (pageProfile) delete pageProfile.role_model_routes;
  const helpUrl = name => pathToFileURL(path.resolve(repoRoot, name)).href.replace(/"/g, '%22');
  const resultPage = (flow, title, filename) => `<section id="${flow}-result" aria-labelledby="${flow}-result-title" tabindex="-1" hidden><h2 id="${flow}-result-title">${title}</h2><p role="status" aria-live="polite" id="${flow}-message" class="result-message">尚未生成本功能的结果。请先完成选择并生成预览。</p><ul id="${flow}-change-summary" class="change-summary"></ul><p id="${flow}-next-step"></p><label>保存文件名<input id="${flow}-filename" type="text" value="${filename}"></label><p class="hint">这是下载文件名，不是配置路径；浏览器使用自己的下载位置。</p><div class="actions"><button id="${flow}-download" type="button" disabled>下载${flow === 'export' ? '配置备份' : '本次操作'}</button><button id="${flow}-copy" type="button" class="secondary" disabled>复制相同内容</button></div><details id="${flow}-payload-details"><summary>查看完整 JSON</summary><textarea aria-label="${title}完整 JSON" id="${flow}-payload" readonly rows="14" spellcheck="false"></textarea></details><p class="hint">本结果只属于当前功能。修改或去除操作绑定本页读取的配置版本；页面过期时请重新生成。</p></section>`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>APA 本地配置</title><style>${css}</style></head>
<body><noscript>此配置页需要启用 JavaScript。请在支持 JavaScript 的浏览器中打开本页并自行选择配置；导出或去除配置可另请助手按明确范围执行。</noscript><main id="setup-app" hidden>
<header><p class="eyebrow">APA · 本地配置</p><h1>配置论文阅读与知识库查询</h1><p class="lead">先确认要配置的项目文件夹和存放位置，再选择完善、去除或导出配置。页面中的填写和下载不会直接保存；交给助手应用并回读后才生效。</p></header>
<section id="project-step" aria-labelledby="project-title"><h2 id="project-title">第一步：确认项目文件夹</h2><p>本页只读取和配置下面这个文件夹中的 APA 设置。存放位置的相对路径都在这里解析；生成的操作文件会记录此路径，助手应用时核对，不符即拒绝。</p><div class="project-root"><span>项目文件夹</span><code id="project-root"></code></div><p id="location" class="hint"></p><p class="notice">这不是你选定的项目？请关闭本页，把正确的绝对路径告诉助手，让其以该路径重新生成页面。会话当前目录不能代替你的选择。</p>
<div id="threshold-step" class="featured-choice"><h3>上下文压缩阈值</h3><p>填写期望触发主会话压缩的 token 数，留空保持当前宿主设置。填写值随“完善配置”的结果交给助手，经设置预览确认后应用。</p><div id="threshold-pick"></div></div>
<h3 id="current-title">本项目自检</h3><p id="host-readiness"></p><p id="query-readiness"></p><p id="readiness"></p><p>阅读运行预检：${{ pass: '通过', blocked: '受阻', unknown: '未知' }[inspection?.reading_preflight?.status] ?? '未知'}。运行时还须核验当前宿主、文件读取、控制产物写入回读及论文来源。</p><p class="hint">这是生成此页面时的只读检查，不会随填写实时变化。“文件可用”只表示路径存在，不代表模型可用或已经完成真实查询、解析或论文阅读。查询不要求阅读依赖。</p><h3>自检遗留问题</h3><div id="setup-issues"></div><h3>宿主能力自检</h3><p class="hint">只读检测，不作为配置答案保存；发现实现方式不等于真实运行已验证。</p><div id="capability-check" class="capabilities"></div><details><summary>查看依赖检查结果</summary><pre id="dependencies"></pre></details><details><summary>查看已保存答案的原始数据（一般无需阅读）</summary><pre id="current"></pre></details><div class="confirm-step"><h3>确认后继续</h3><p class="hint">继续前请查看上方自检结果、遗留问题和宿主能力；下一步不再显示这些信息，可随时返回本页查看。</p><label class="confirm"><input id="project-confirm" type="checkbox">这是我选定的项目文件夹，我已查看自检结果，在这里配置</label><div class="actions"><button id="project-continue" type="button" disabled>确认，继续设置存放位置</button></div></div></section>
<section id="locations-step" aria-labelledby="locations-title"><h2 id="locations-title">第二步：存放位置</h2><p>执行记录、解析资料和阅读候选保存在所选项目内；MinerU 可复用项目外已有环境，请填写绝对路径。建议项目所在硬盘有充足剩余容量。每项下方显示实际位置；已有设置合适时直接继续。勾选修改的位置会并入“完善配置”的预览；只想改位置时，也进入“完善配置”并在任一页预览。</p><div id="location-fields"></div><fieldset id="installation-options" class="choices"><legend>计划安装的组件</legend><p>默认勾选，可取消。写作指导在完善配置中选择。预览时列出最终选择，安装前另行核对已有项、缺项、目标和影响。</p></fieldset><details><summary>尚未确定目录？查看一组项目目录示例</summary><p><code>Eval/apa-v3/runs</code> 保存执行记录，<code>Eval/apa-v3/parse</code> 保存解析资料，<code>Eval/apa-v3/reading</code> 保存候选。按钮只填入这三个目录，不会选择模型、安装环境或应用设置。</p><button id="suggestions" type="button" class="secondary">填入这组示例，稍后统一预览</button></details><div class="actions"><button id="locations-back" type="button" class="secondary">返回上一步</button><button id="locations-continue" type="button">继续，选择要做的事</button></div></section>
<nav aria-label="配置操作"></nav>
<section id="function-menu" aria-labelledby="function-title"><h2 id="function-title">第三步：选择要做的事</h2><p>三个功能分别操作，各有自己的步骤、预览和输出。返回此处可切换功能，已填写的内容会保留。</p><div class="function-choices"><article><h3>完善配置</h3><p>补齐或修改宿主派发、查询偏好、模型、写作设置，也可导入已有备份；上一步的位置修改在这里一并预览。</p><button id="enter-edit" type="button">完善配置</button></article><article><h3>去除配置</h3><p>选择全部或部分配置答案，预览后生成去除操作。</p><button id="enter-remove" type="button" class="secondary">去除配置</button></article><article><h3>导出配置</h3><p>将当前已保存的答案单独备份，自行命名并下载。</p><button id="enter-export" type="button" class="secondary">导出配置</button></article></div><div class="actions"><button id="functions-back" type="button" class="secondary">返回修改项目或存放位置</button></div></section>
<section aria-labelledby="start-title"><h2 id="start-title">填写后，怎样让设置生效？</h2><ol class="steps"><li><strong>选择并填写</strong><span>勾选要修改的项目。输入框变灰表示这一项保持原样。</span></li><li><strong>预览本次变化</strong><span>点击“预览全部已选修改”，检查中文的修改前后说明。</span></li><li><strong>交给助手应用</strong><span>下载操作文件或复制内容，发给助手并说“请应用这份配置”。</span></li></ol><p class="notice">网页中的填写和下载都不会直接保存到知识库。助手应用后会回读结果；需要继续调整时，请让助手重新生成此页。</p><p>查询设置用于后续问题；阅读设置只用于新论文，已有论文运行保持原设置。依赖安装另外处理：先检测并报告已有项、缺失项、安装目标和影响，再由你明确选择安装。</p></section>
<section id="edit" aria-labelledby="edit-title"><h2 id="edit-title">完善配置：查询与阅读设置</h2><p>一次阅读会先解析 PDF，再由科学角色形成底稿，接着生成双语笔记，按所选方式整理呈现，最后核验候选。查询模型和回答偏好可单独设置；专题候选目录及写作指导与阅读共用，其他阅读设置不影响库内查询。</p><div class="explanation"><h3>先区分三个概念</h3><dl><dt>角色：负责做什么</dt><dd>例如梳理证据、解释方法、写中文笔记。同一种模型可以承担多个独立角色。</dd><dt>模型：由哪个 AI 执行</dt><dd>“指定模型”从助手检测到的本宿主可用模型中选择；没有检测结果时需要手动填写模型标识。“跟随主会话”沿用开始这次运行时主会话的模型和推理强度。拿不准时可以先保留已有选择，或让助手重新检测。</dd><dt>推理强度：给模型多少推理空间</dt><dd>指定模型或通过 API 执行时，从相应检测结果中选择档位。所选模型无推理强度参数时不显示此项。较高强度通常需要更多时间或用量，不保证适合所有任务。</dd></dl></div><p><strong>填写方式：</strong>先勾选每项标题旁的“修改此项”，再填写。未勾选项目保持原值；“可选”项目未配置时有明确的继承或默认路径。清空输入框不会移除旧答案，要移除请使用“去除设置”。</p><div id="fields"></div><button id="generate" type="button">预览本次修改</button></section>
<section id="import-section" aria-labelledby="import-title"><h2 id="import-title">导入已有配置备份</h2><p>适用于恢复以前导出的设置，或把另一知识库的选择作为起点。请选择通过“导出备份”保存的 JSON 文件；“修改操作文件”不是备份，不能在这里导入。其他机器的模型和路径仍需检查是否可用；备份里的子代理派发方式属于当时检测的宿主，与当前宿主不同时不要勾选，应重新检测后采用。</p><ol><li>选择备份文件。</li><li>查看“当前值 → 备份值”，勾选需要采用的变化。</li><li>点击下方预览，再把操作交给助手应用。未勾选项及备份中没有的项都保持原值。</li></ol><label>选择配置备份文件<input id="import-file" type="file" accept=".json,application/json"></label><p>读入后也会把备份值填到各配置页供查看，但不自动勾选或保存。导入和手动修改分别生成预览，请选择本次要执行的一种。</p><div id="differences" class="choices"></div><button id="generate-import" type="button" class="secondary">预览选中的导入变化</button></section>
<section id="remove" aria-labelledby="remove-title"><h2 id="remove-title">去除设置：清掉不再使用的答案</h2><p>适用于重新配置全部环境，或移除某项单独设置。只清除配置答案，不删除论文、笔记和解析资料，不卸载软件，也不改变已有运行。</p><p><strong>应用后会怎样：</strong>清除必填项后，新论文需要先补全设置；清除查询模型后恢复跟随当前会话，清除查询偏好后恢复跟随问题语言并按问题决定详略和讲解程度；清除科学角色的单独设置后，该角色重新使用共同模型。清除可选 Python 或 MinerU 配置路径后，会从 MinerU 安装目录派生路径。清除子代理派发方式后，新论文和查询改按 Codex 的方式派发，只能在 Codex 中运行；换宿主时应重新检测并采用新结果，而不是只清除。</p><label><input id="remove-all" type="checkbox" checked>去除全部配置答案（默认；想保留部分时请取消勾选）</label><fieldset id="remove-fields" class="choices"><legend>仅去除以下选中项目</legend></fieldset><button id="generate-remove" type="button" class="secondary">预览将要去除的设置</button><details><summary>查看将移除的原始字段和值</summary><pre id="removal-preview">尚未生成去除预览。</pre></details></section>
<section id="export-section" aria-labelledby="export-title"><h2 id="export-title">导出备份：保存当前已生效的设置</h2><p>需要保留一份设置以便恢复，或带到另一知识库时使用。备份包含子代理派发方式、查询偏好、模型、路径和技能选择，不含论文、笔记或软件。本页尚未交给助手应用的修改不会进入备份。</p><p>先生成备份，再到结果区命名并下载。以后可在“导入已有配置备份”中读取。若想备份刚修改的设置，先交给助手应用并重新生成页面。备份可能含本机路径，分享前请查看内容。</p><button id="export" type="button" class="secondary">生成当前已保存设置的备份</button></section>
${resultPage('edit', '完善配置：本次修改与下一步', 'apa-config-operation.json')}
${resultPage('remove', '去除配置：本次范围与下一步', 'apa-config-remove.json')}
${resultPage('export', '导出配置：备份与下载', 'apa-config-backup.json')}
<aside><h2>设置之外的事</h2><p>这些选择不会替代每篇论文的来源范围、预算和发布批准。双语阅读、证据要求、整体审查及受控发布规则仍然生效。</p><p>需要安装时，先让助手按 <a href="${helpUrl('SETUP.md')}">安装说明</a>出具检测报告，再明确选择要安装的项目。完整使用流程见 <a href="${helpUrl('README.md')}">README</a>，字段细则见 <a href="${helpUrl('docs/CONFIGURATION.md')}">配置说明</a>。</p></aside>
</main><script id="apa-setup-data" type="application/json">${jsonForHtml({ snapshot, inspection, queryInspection, hostProfile: pageProfile, repoRoot: path.resolve(repoRoot), setupDefaults })}</script><script>${script}\nconst data = JSON.parse(document.getElementById('apa-setup-data').textContent); mountApaSetup(document, data.snapshot, data.inspection, data.queryInspection, data.hostProfile, data.repoRoot, data.setupDefaults);</script></body></html>`;
}
