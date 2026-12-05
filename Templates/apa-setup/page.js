export const scienceRoles = ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'];
export const writingRoles = ['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'];
export const writingSkills = ['nature-writing', 'nature-polishing', 'humanizer', 'humanizer-zh', 'stss'];
const ideationSkills = ['brainstorming-research-ideas', 'creative-thinking-for-research'];
const natureSkills = ['nature-writing', 'nature-polishing'];
const sharedSkillKey = 'writing_skills.nature-shared';
const installationOptions = { mineru: 'MinerU 解析器', global_integration: '全局 MinerU 启动器', better_embedded_canvas: 'Better Embedded Canvas' };
const roleNames = { evidence: '证据梳理', methods: '研究设计与方法', results: '结果与图表', interpretation: '解释与局限', 'scientific-reading': '科学阅读综合', integration: '内容整合', 'english-writer': '英文写作', 'chinese-writer': '中文写作', translation: '翻译', 'reading-editor': '阅读编辑', 'independent-verifier': '独立核验' };
const roleHelp = { evidence: '找出主结论对应的证据和关键缺口。', methods: '解释研究怎样设计、方法怎样运行。', results: '解释结果、数值关系和图表。', interpretation: '判断结论强度、替代解释和适用边界。', 'scientific-reading': '把分散材料组织成完整研究讲解。', integration: '合并各角色内容，处理分歧，交给写作角色。', 'english-writer': '写英文阅读笔记。每篇论文只运行原文语言对应的写作角色：论文原文是英文时由它根据科学底稿完整成文，原文是中文时不运行；这里仍需保存模型选择。', 'chinese-writer': '写中文阅读笔记。每篇论文只运行原文语言对应的写作角色：论文原文是中文时由它根据科学底稿完整成文，原文是英文时不运行；这里仍需保存模型选择。', translation: '把已接受的原文稿译成另一种语言，模块与小节一一对应，按目标语言习惯表达。只依据原文稿、术语表和双语标签，不接收科学底稿；发现原文稿的问题时回报给原文写作角色，不自行改写事实。', 'reading-editor': '整理阅读笔记的重点、层级和导航；不是再分析一遍论文。仅在“笔记呈现方式”中选择阅读编辑时调用，但这里仍需保存模型选择。', 'independent-verifier': '审查最终候选的关键内容、双语意义和呈现；独立核验指独立任务，不要求换成不同型号的模型。' };
const skillHelp = { 'nature-writing': '帮助组织科学论证和解释方法步骤。', 'nature-polishing': '帮助改善已有学术表达，保留事实和术语。', 'nature-shared': 'Nature 两项技能共同依赖的指导；启用其中任一项时也要启用它。', humanizer: '减少英文中的模板句、空泛表达与机械结构。', 'humanizer-zh': '减少中文翻译腔、套话与机械表达。', stss: '减少冗余的自我说明和防御性措辞，保留必要科学限定。', 'brainstorming-research-ideas': '可选构思指导：从张力、边界与方法迁移产生研究方向，在同一次构思任务内使用。', 'creative-thinking-for-research': '可选构思指导：使用类比、组合与约束操纵扩展候选方向，在同一次构思任务内使用。' };
export const groups = [
  { id: 'host', title: '运行宿主与子代理派发', help: '阅读时，各角色由当前宿主（如 Codex、Claude Code）派发子代理执行。这里保存的派发方式来自助手对自身环境的检测：用哪个工具、模型和推理强度参数叫什么、怎样保证子代理从全新上下文开始。换宿主后请让助手重新检测，再决定是否更新。' },
  { id: 'query', title: '知识库查询', help: '选择库内回答使用的模型、默认语言、详略和讲解对象。当次问题中的明确要求优先；未配置时跟随问题语言，按问题决定详略和讲解程度。查询只用一个回答任务，不要求配置论文阅读依赖。专题候选复用“存放位置”中的阅读候选目录，表达规则复用“可选写作指导”；保存已有回答不会因这些默认偏好自动重写正文。' },
  { id: 'models', title: '角色模型', help: '论文阅读的十一个角色分为四组。先为整组选择模型和推理强度，再在“按角色单独设置”中勾选需要单独配置的角色。生成配置时，单独设置优先于组设置，与勾选顺序无关。跟随主会话的模型会在新论文运行开始时固定下来。' },
  { id: 'roles', title: '按角色单独设置（可选）', help: '只有想让某个角色与所在组不同时才填写，这里列出全部十一个角色。专项分析组的角色（研究设计与方法、结果与图表、解释与局限、科学阅读综合）未单独设置时沿用该组的共同模型；证据梳理与内容整合未单独设置时也沿用它。已有单独设置若不再需要，请在“去除配置”中移除该项，恢复继承。', collapsed: true },
  { id: 'paths', title: '工作文件和阅读笔记存到哪里', location: true, help: '三个目录分别存放执行记录、解析资料和最终阅读候选，不需要自己为每篇论文建目录，系统会追加独立运行编号。填写相对于上一步所选项目的路径，例如 Eval/apa-v3/runs；也可用位于该项目内的绝对路径。改路径只影响新运行，不会搬动已有文件。' },
  { id: 'parser', title: 'MinerU PDF 解析环境放在哪里', location: true, help: 'MinerU 把 PDF 转为后续阅读所需的文字、表格和图片。这一块选择已安装的环境，不选择语言模型。运行目录是必填项，可填写项目内相对路径（如 .runtime/mineru），或已有外部环境的绝对路径；若还没有安装，先让助手检测并报告缺项与安装目标，再决定安装。仅填写路径不会安装软件。' },
  { id: 'reading', title: '笔记呈现', help: '决定写作与翻译完成后是否增加阅读编辑整理。每篇论文的写作语言由论文实际原文语言决定：原文语言对应的写作角色先成稿，翻译角色再译成另一种语言，此处不需要选择语言顺序。直接使用写作与翻译结果可省去编辑这一步；阅读编辑会整理重点、编号层级和目录，需要计入本次运行预算。两种方式都沿用一次整体审查和既有发布规则。' },
  { id: 'skills', title: '是否使用额外写作指导', help: '首次配置默认勾选五项写作指导，可取消或修改 SKILL.md 路径。勾选任一 Nature 技能会自动附带 nature-shared。预览会列出最终选择，安装前由助手另行检查安装目标和缺项。' }
];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const optionNames = { '': '请选择…', explicit: '指定模型和推理强度', 'follow-main': '跟随当前主会话', true: '启用这项指导', false: '不使用这项指导', en: '先写英文，再写中文', 'zh-CN': '先写中文，再写英文', writer: '直接使用写作与翻译结果', 'reading-editor': '由阅读编辑整理重点、层级与导航', none: '不启用推理 · none', minimal: '最低 · minimal', low: '低 · low', medium: '中 · medium', high: '高 · high', xhigh: '更高 · xhigh', max: '最大 · max', ultra: '最高 · ultra' };
export const fields = [
  { key: 'host', label: '子代理派发方式', type: 'host', group: 'host', help: '只能采用本次检测结果或保持原值，不手工拼写工具参数。检测结果属于助手的自我报告，真实派发是否成功仍以实际运行为准。' },
  { key: 'models.query', label: '知识库查询模型（可选）', type: 'model', group: 'query', help: '未保存或移除此项时，查询跟随当前会话的模型与推理强度。指定组合须由当前宿主确认支持；不支持时停止并说明，不会自动换模型。查询不需要阅读目录、MinerU 或写作指导。' },
  { key: 'query.answer_language', label: '默认回答语言（可选）', type: 'select', group: 'query', help: '问题中没有明确语言要求时使用。未配置时跟随问题语言；更新已有专题时保留该专题的语言。', options: ['question', 'zh-CN', 'en'], optionNames: { question: '跟随问题语言', 'zh-CN': '中文', en: '英文' }, defaultValue: 'question' },
  { key: 'query.detail', label: '默认回答详略（可选）', type: 'select', group: 'query', help: '未配置时按问题决定详略。简明回答仍保留会改变结论的证据、研究条件和局限。', options: ['adaptive', 'concise', 'detailed'], optionNames: { adaptive: '按问题决定', concise: '简明回答', detailed: '详细讲解' }, defaultValue: 'adaptive' },
  { key: 'query.audience', label: '默认讲解对象（可选）', type: 'select', group: 'query', help: '未配置时按问题决定解释程度。面向初学者时补足必要术语与方法背景；面向研究者时保留专业表达。', options: ['adaptive', 'beginner', 'researcher'], optionNames: { adaptive: '按问题决定', beginner: '文献阅读初学者', researcher: '相关领域研究者' }, defaultValue: 'adaptive' },
  // models.science is written only through the 专项分析 group control, so it has no field row of its own.
  { key: 'models.science', label: '六个科学角色的共同模型', type: 'model', group: 'models', groupOnly: true },
  ...scienceRoles.map(role => ({ key: `models.overrides.${role}`, role, label: `${roleNames[role]}的单独设置`, type: 'model', group: 'roles', help: roleHelp[role] })),
  ...writingRoles.map(role => ({ key: `models.roles.${role}`, role, label: `${roleNames[role]}模型`, type: 'model', group: 'roles', help: roleHelp[role] })),
  { key: 'paths.runs', label: '执行记录目录', type: 'text', group: 'paths', help: '保存角色交接、执行记录和恢复检查点。例：Eval/apa-v3/runs。' },
  { key: 'paths.parse', label: 'PDF 解析结果目录', type: 'text', group: 'paths', help: '保存从 PDF 提取的文字、表格和图像资料。例：Eval/apa-v3/parse。' },
  { key: 'paths.candidates', label: '阅读候选目录', type: 'text', group: 'paths', help: '生成的双语笔记、图表和知识链接放在这里，可打开阅读。候选尚未正式发布到 Wiki。例：Eval/apa-v3/reading。' },
  { key: 'parser.runtime_home', label: 'MinerU 安装目录', type: 'text', group: 'parser', help: '填写环境文件夹，不是论文 PDF 或解析结果目录。例：.runtime/mineru。' },
  { key: 'parser.python', label: 'Python 程序路径（可选）', type: 'text', group: 'parser', help: '未配置时使用 MinerU 安装目录下的 venv/Scripts/python.exe。仅在实际位置不同或需明确指定时填写。' },
  { key: 'parser.config_path', label: 'MinerU 配置文件（可选）', type: 'text', group: 'parser', help: '未配置时使用 MinerU 安装目录下的 config.yaml。应填现有文件路径，不是文件内容。' },
  { key: 'parser.max_concurrent', label: 'MinerU 同时解析上限（可选）', type: 'positive-integer', group: 'parser', help: '填写正整数。未配置时根据本机总内存决定。上限适用于此知识库中的 MinerU 解析。' },
  { key: 'reading.presentation_mode', label: '笔记呈现方式', type: 'select', group: 'reading', help: '直接使用写作结果：省去编辑这一步。阅读编辑：额外整理重点、编号层级和目录，需要计入本次运行预算。', options: ['writer', 'reading-editor'] },
  ...writingSkills.map(key => ({ key: `writing_skills.${key}`, label: key, type: 'skill', group: 'skills', help: skillHelp[key] })),
  ...ideationSkills.map(key => ({ key: `writing_skills.${key}`, label: key, type: 'skill', group: 'query', help: skillHelp[key] }))
];

// Saved by older versions; still legal in the schema and importable, but new runs read the paper's own source language.
const legacyLabels = { 'reading.source_language': '首先写作的语言（旧设置，新运行不再使用）', [sharedSkillKey]: 'nature-shared' };
export const modelGroupSummary = '关键判断 ≥ 原文写作 ＞ 专项分析 ≥ 呈现与翻译';
// A group choice is only a combined control: it writes the same value to each configuration key listed here.
export const modelGroups = [
  { id: 'judgment', title: '关键判断', roles: ['evidence', 'integration', 'independent-verifier'], keys: ['models.overrides.evidence', 'models.overrides.integration', 'models.roles.independent-verifier'], strength: '最高', help: '事实、来源归属和知识节点在这里定型，下游只能照用、无法纠正；已有运行中的实质问题都源自证据梳理与内容整合。独立核验是最后一道检查，弱了会漏掉上游错误。因此这一组不宜低于原文写作组。' },
  { id: 'writing', title: '原文写作', roles: ['english-writer', 'chinese-writer'], keys: ['models.roles.english-writer', 'models.roles.chinese-writer'], strength: '高', help: '决定成稿讲解是否完整、连贯、适合初学者；事实以内容整合为准，所以对独立判断的要求略低于关键判断组。可与关键判断同级或低一档。每篇论文只运行原文语言对应的那一个写作角色。' },
  { id: 'analysis', title: '专项分析', roles: ['methods', 'results', 'interpretation', 'scientific-reading'], keys: ['models.science'], strength: '中等', help: '各角色范围窄、输出明确，结果会经科学阅读综合与内容整合交叉整合；它们读原文量大，降一档省用量明显。不宜放到最低，方法解释和数值关系仍须准确。中等即可。' },
  { id: 'presentation', title: '呈现与翻译', roles: ['reading-editor', 'translation'], keys: ['models.roles.reading-editor', 'models.roles.translation'], strength: '较低', help: '阅读编辑只整理结构，不改科学段落；翻译依据已接受的原文稿，不需要重新推理科学内容，主要要求术语一致和语言自然。主要阅读译文语言时（例如英文论文、你读中文稿），翻译不宜过低。这一组可以较低。' }
];
// What each group writes, shown under its strength.
export const groupWrites = { judgment: '写入证据梳理与内容整合的单独设置，以及独立核验的模型。', analysis: '只写入六个科学角色的共同模型；证据梳理、内容整合未单独设置时也沿用它。', writing: '写入英文写作与中文写作的模型。', presentation: '写入阅读编辑与翻译的模型。' };

export function groupCurrent(config, group) {
  const values = group.keys.map(key => getValue(config, key));
  if (values.every(value => JSON.stringify(value) === JSON.stringify(values[0]))) return { uniform: true, value: values[0] };
  return { uniform: false, perKey: group.keys.map((key, index) => ({ role: group.roles[index], key, value: values[index] })) };
}

export function describeGroupCurrent(config, group) {
  const current = groupCurrent(config, group);
  if (current.uniform) return current.value === undefined ? '未配置' : describeValue(current.value, group.keys[0]);
  return current.perKey.map(item => `${roleNames[item.role]}：${item.value === undefined ? '未配置' : describeValue(item.value, item.key)}`).join('；');
}


function apiModelFor(option, model, current) {
  const detected = option?.models.find(item => item.id === model);
  if (current?.mode !== 'external-api' || current.provider !== option?.provider || current.model !== model) return detected;
  const efforts = detected?.efforts ?? (current.capabilities?.efforts ?? []).map(value => ({ value, status: 'saved' }));
  const displayed = detected ?? { id: model, efforts, imageInput: current.capabilities?.image_input };
  if (!current.reasoning_effort || efforts.some(item => item.value === current.reasoning_effort)) return displayed;
  return { ...displayed, efforts: [...efforts, { value: current.reasoning_effort, status: 'saved' }] };
}

function externalApiChoice({ model, reasoning_effort, provider, credential_env }, option, current) {
  if (!option || provider !== option.provider) throw new Error('此页尚未开启该外部 API 的角色设置。');
  const detected = apiModelFor(option, model, current);
  if (!detected) throw new Error('请选择已列出的 API 模型。');
  if (detected.efforts.length
    ? !detected.efforts.some(item => item.value === reasoning_effort)
    : Boolean(reasoning_effort)) throw new Error('请选择此 API 模型的推理档位。');
  if (typeof credential_env !== 'string' || !new RegExp(option.credentialEnvPattern).test(credential_env)) throw new Error('此选择缺少有效的 API 凭据引用，请让助手更新检测结果。');
  const live = option.models.find(item => item.id === model);
  const usableLive = live && (reasoning_effort
    ? live.efforts.some(item => item.value === reasoning_effort)
    : !live.efforts.length);
  const capabilities = usableLive ? {
    efforts: live.efforts.map(item => item.value),
    reasoning_supported: live.reasoningSupported ?? Boolean(live.efforts.length),
    ...(live.imageInput === undefined ? {} : { image_input: live.imageInput })
  } : current?.capabilities;
  return {
    mode: 'external-api', provider, model, ...(reasoning_effort ? { reasoning_effort } : {}), credential_env,
    ...(capabilities ? { capabilities } : {})
  };
}

function validExternalApiBackup(value, option) {
  const { model, reasoning_effort, credential_env, capabilities } = value;
  const validEffort = effort => typeof effort === 'string' && new RegExp(option.effortPattern).test(effort);
  if (typeof model !== 'string' || !new RegExp(option.modelPattern).test(model)
    || reasoning_effort !== undefined && !validEffort(reasoning_effort)
    || typeof credential_env !== 'string' || !new RegExp(option.credentialEnvPattern).test(credential_env)
    || Object.keys(value).some(field => !['mode', 'provider', 'model', 'reasoning_effort', 'credential_env', 'capabilities'].includes(field))) return false;
  if (capabilities === undefined) return model === 'deepseek-v4.1-flash' && ['high', 'max'].includes(reasoning_effort);
  if (!capabilities || typeof capabilities.reasoning_supported !== 'boolean' || !Array.isArray(capabilities.efforts)
    || !capabilities.efforts.every(validEffort) || new Set(capabilities.efforts).size !== capabilities.efforts.length
    || Object.hasOwn(capabilities, 'image_input') && typeof capabilities.image_input !== 'boolean'
    || Object.keys(capabilities).some(field => !['efforts', 'reasoning_supported', 'image_input'].includes(field))) return false;
  return capabilities.efforts.length
    ? capabilities.reasoning_supported && capabilities.efforts.includes(reasoning_effort)
    : reasoning_effort === undefined;
}

const hostApiKey = ({ provider, model, reasoning_effort }) => JSON.stringify([provider, model, reasoning_effort ?? null]);
const hostApiLabel = ({ provider, model, reasoning_effort }) => `${provider} / ${model}${reasoning_effort ? ` · ${reasoning_effort}` : ''}`;

export function modelFieldValue(label, values, hostProfile = null, externalApi = null, current, hostApi = null) {
  if (!values.mode) throw new Error(`请填写已选择的 ${label}；需要清除时使用去除配置。`);
  if (values.mode === 'host-api') {
    const selected = hostApi?.candidates.find(item => item.status === 'conditional' && hostApiKey(item) === values.hostApiChoice);
    if (!selected) throw new Error(`请选择已核对宿主映射的 ${label} API 模型。`);
    const { provider, model, reasoning_effort } = selected;
    return { mode: 'host-api', provider, model, ...(reasoning_effort === undefined ? {} : { reasoning_effort }) };
  }
  if (values.mode === 'external-api') return externalApiChoice({
    provider: externalApi?.provider, model: values.apiModel, reasoning_effort: values.apiEffort,
    credential_env: current?.mode === 'external-api' && current.provider === externalApi?.provider ? current.credential_env : externalApi?.credential_env
  }, externalApi, current);
  const value = fieldValue({ type: 'model' }, values);
  const efforts = effortOptionsFor(hostProfile, value.model);
  if (values.mode === 'explicit' && (!value.model || !value.reasoning_effort && (efforts === null || efforts.length))) throw new Error(`请填写 ${label} 的模型与推理强度。`);
  return value;
}

// Resolve the effective choice for each key before comparing it with the saved configuration.
export function collectModelSet({ config, hostProfile = null, externalApi = null, hostApi = null, groupSelections = {}, roleSelections = {} }) {
  const chosen = {};
  for (const [id, values] of Object.entries(groupSelections)) {
    const group = modelGroups.find(item => item.id === id);
    for (const key of group.keys) {
      if (Object.hasOwn(roleSelections, key)) continue;
      chosen[key] = modelFieldValue(`${group.title}组`, values, hostProfile, externalApi, getValue(config, key), hostApi);
    }
  }
  for (const [key, values] of Object.entries(roleSelections)) {
    const query = key === 'models.query';
    chosen[key] = modelFieldValue(fieldLabel(key), values, hostProfile, query ? null : externalApi, getValue(config, key), query ? null : hostApi);
  }
  return Object.fromEntries(Object.entries(chosen).filter(([key, value]) => JSON.stringify(getValue(config, key)) !== JSON.stringify(value)));
}

export function unknownConfigKeys(answers) {
  return Object.keys(flattenConfig(answers)).filter(key => !(key in legacyLabels) && !fields.some(field => key === field.key || (field.type === 'skill' && [field.key + '.enabled', field.key + '.path'].includes(key))));
}

export function fieldLabel(key) {
  return fields.find(field => key === field.key || key.startsWith(field.key + '.'))?.label || legacyLabels[key] || key;
}

export function describeValue(value, key) {
  if (key === 'models.query' && (value === undefined || value?.mode === 'follow-main')) return '跟随当前会话（在本次查询开始时确定）';
  const field = fields.find(field => field.key === key);
  if (value === undefined && field?.defaultValue) return `未配置；默认${field.optionNames[field.defaultValue]}`;
  if (value === undefined) return '尚未配置';
  if (value?.mode === 'follow-main') return '跟随主会话（在新运行开始时固定）';
  if (value?.mode === 'external-api') return `通过 API 执行 · ${value.model}${value.reasoning_effort ? ` · ${value.reasoning_effort}` : ''}`;
  if (value?.mode === 'host-api') return `由宿主创建 API 模型子代理 · ${hostApiLabel(value)}`;
  if (value?.mode === 'explicit') return value.reasoning_effort === undefined ? `${value.model}；无推理强度参数` : `${value.model}；推理强度：${optionNames[value.reasoning_effort] || value.reasoning_effort}`;
  if (key === 'host' && value?.dispatch) return describeDispatch(value.name, value.dispatch);
  if (value && typeof value === 'object' && 'enabled' in value) return value.enabled ? `启用；${value.path || '尚未填写 SKILL.md 路径'}` : '不使用';
  return field?.optionNames?.[value] || (key?.startsWith('reading.') ? optionNames[value] || String(value) : String(value));
}

export function describeChanges(snapshot, payload) {
  if (payload.schema_version === 'apa-config-export-1.0') return ['备份本页打开时已保存的配置，不包含尚未应用的表单修改。'];
  if (payload.action === 'remove') {
    const keys = payload.all ? Object.keys(flattenConfig(snapshot.config)) : payload.remove;
    return keys.map(key => `${fieldLabel(key)}：${describeValue(getValue(snapshot.config, key), key)} → 移除答案`);
  }
  const threshold = payload.host_settings?.threshold_compaction;
  const installation = payload.installation;
  const skills = installation?.companion_skills;
  return [
    ...Object.entries(payload.set).map(([key, value]) => `${key === sharedSkillKey && value.enabled ? '自动附带 nature-shared' : fieldLabel(key)}：${describeValue(getValue(snapshot.config, key), key)} → ${describeValue(value, key)}`),
    ...(installation ? [
      ...Object.entries(installationOptions).map(([id, name]) => `安装选择 · ${name}：${installation[id] ? '已选' : '已取消'}`),
      `安装选择 · 写作指导：${skills.join('、') || '全部取消'}${natureSkills.some(name => skills.includes(name)) ? '（自动附带 nature-shared）' : ''}`
    ] : []),
    ...(threshold ? [`宿主压缩阈值（${threshold.host}）：候选 ${threshold.tokens} token → 不写入个人配置；助手应用时据此生成宿主设置预览，你确认后才写入`] : []),
    ...Object.entries(payload.issue_choices ?? {}).map(([id, choice]) => `自检遗留问题 ${id}：${issueChoiceOptions[id.split(':')[0]]?.[choice] || choice} → 不写入个人配置；交给助手按此处理`)
  ];
}

// The threshold input travels with the copied operation.
export function thresholdHostSetting(raw, host) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const tokens = /^[0-9]+$/.test(text) ? Number(text) : null;
  if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error('候选阈值须为正的 token 整数；不设置时请清空。');
  if (!host) throw new Error('本页没有宿主检测结果，无法记录候选阈值。请让助手先检测自身环境再生成页面。');
  return { threshold_compaction: { host, tokens } };
}

export function describeDispatch(name, dispatch) {
  const effort = dispatch.effort_argument ? `推理强度参数 ${dispatch.effort_argument}` : '无推理强度参数';
  const fresh = dispatch.fresh_context ? `新上下文 ${dispatch.fresh_context.argument}=${JSON.stringify(dispatch.fresh_context.value)}` : '默认即新上下文';
  const model = dispatch.model_argument ? `模型参数 ${dispatch.model_argument}` : '不能选择模型（子代理沿用主会话）';
  const fixed = Object.entries(dispatch.fixed_arguments ?? {}).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return `${name}：${dispatch.tool}（${model}，${effort}，任务参数 ${dispatch.instruction_argument}，${fresh}${fixed.length ? `，固定参数 ${fixed.join('、')}` : ''}）`;
}

// Effort choices for a model: null when no host profile lists it (manual entry keeps the full vocabulary).
export function effortOptionsFor(hostProfile, model) {
  const detected = hostProfile?.models?.find(item => item.model === model);
  return detected ? [...detected.reasoning_efforts] : null;
}

export function getValue(config, key) {
  return key.split('.').reduce((value, part) => value?.[part], config);
}

export function flattenConfig(config, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(config || {})) {
    if (key === 'schema_version') continue;
    const name = prefix ? `${prefix}.${key}` : key;
    if (name !== 'host' && value && typeof value === 'object' && !Array.isArray(value) && !('mode' in value) && !('model' in value) && !('enabled' in value)) Object.assign(result, flattenConfig(value, name));
    else result[name] = value;
  }
  return result;
}

export function configDifferences(before, after) {
  const left = flattenConfig(before);
  const right = flattenConfig(after);
  return Object.keys(right).filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key])).map(key => ({ key, before: left[key], after: right[key] }));
}

export function createOperation(snapshot, { action = 'patch', set = {}, remove = [], all = false, hostSettings = null, issueChoices = {}, installation = null } = {}) {
  // repo_root binds a page-generated operation to the project folder the user confirmed on the first page.
  const base = { schema_version: 'apa-config-operation-1.0', base_fingerprint: snapshot.fingerprint, ...(snapshot.repo_root ? { repo_root: snapshot.repo_root } : {}), action };
  if (action === 'remove') return all ? { ...base, all: true } : { ...base, remove: [...new Set(remove)] };
  return { ...base, set, ...(remove.length ? { remove: [...new Set(remove)] } : {}), ...(hostSettings ? { host_settings: hostSettings } : {}), ...(Object.keys(issueChoices).length ? { issue_choices: issueChoices } : {}), ...(installation ? { installation } : {}) };
}

export function serializePayload(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export async function copySetupPayload(payload, clipboard = globalThis.navigator?.clipboard) {
  if (!clipboard?.writeText) return false;
  try { await clipboard.writeText(serializePayload(payload)); return true; } catch { return false; }
}

export const setupPages = [
  { id: 'project', title: '第一步：确认项目文件夹' },
  { id: 'locations', title: '第二步：存放位置' },
  { id: 'functions', title: '第三步：选择要做的事' },
  { id: 'host', title: '运行宿主与派发', flow: 'edit' },
  { id: 'query', title: '知识库查询', flow: 'edit' },
  { id: 'models', title: '角色模型', flow: 'edit' },
  { id: 'reading', title: '笔记呈现', flow: 'edit' },
  { id: 'skills', title: '可选写作指导', flow: 'edit' },
  { id: 'import-section', title: '导入已有备份（可选）', flow: 'edit' },
  { id: 'edit-result', title: '完善配置结果', flow: 'edit' },
  { id: 'remove', title: '选择去除范围', flow: 'remove' },
  { id: 'remove-result', title: '去除配置结果', flow: 'remove' },
  { id: 'export-section', title: '导出已保存配置', flow: 'export' },
  { id: 'export-result', title: '配置备份结果', flow: 'export' }
];
const flowNames = { edit: '完善配置', remove: '去除配置', export: '导出配置' };

export function createSetupResults() {
  const results = {
    edit: { payload: null, filename: 'apa-config-operation.json' },
    remove: { payload: null, filename: 'apa-config-remove.json' },
    export: { payload: null, filename: 'apa-config-backup.json' }
  };
  return { get: flow => results[flow], set: (flow, payload) => { results[flow].payload = payload; }, clear: flow => { results[flow].payload = null; } };
}

// Navigation only changes visibility. Existing form nodes and generated payloads stay intact.
export function createSetupNavigator({ pages, buttons, status, previous, next, onChange = () => {} }) {
  let current = 0;
  let flow;
  const show = id => {
    const index = pages.findIndex(page => page.id === id);
    if (index < 0) throw new Error('未知的配置页面');
    if (pages[index].flow !== flow) throw new Error('请从首页进入该功能；当前功能不能跳转到其他功能。');
    current = index;
    const active = pages.filter(page => page.flow === flow);
    const position = active.findIndex(page => page.id === id);
    pages.forEach((page, position) => { page.element.hidden = position !== current; });
    buttons.forEach((button, position) => {
      button.hidden = !flow || pages[position].flow !== flow;
      if (position === current) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    });
    status.textContent = flow ? `${flowNames[flow]} · 第 ${position + 1} / ${active.length} 页 · ${pages[current].title}` : '选择配置功能';
    previous.disabled = position === 0;
    next.disabled = position === active.length - 1;
    onChange(pages[current]);
  };
  buttons.forEach((button, position) => button.addEventListener('click', () => show(pages[position].id)));
  const move = delta => {
    const active = pages.filter(page => page.flow === flow);
    const index = active.findIndex(page => page.id === pages[current].id);
    show(active[Math.max(0, Math.min(active.length - 1, index + delta))].id);
  };
  previous.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  show(pages[0].id);
  // The start pages (project, locations, functions) have no flow; home returns to the function menu.
  return { show, enter: value => { if (!flowNames[value]) throw new Error('未知的配置功能'); flow = value; show(pages.find(page => page.flow === flow).id); }, home: (id = 'functions') => { flow = undefined; show(id); }, current: () => pages[current].id };
}

export function fieldValue(field, values, hostProfile = null) {
  if (field.type === 'model') return values.mode === 'follow-main' ? { mode: 'follow-main' } : { mode: 'explicit', model: values.model.trim(), ...(values.effort ? { reasoning_effort: values.effort } : {}) };
  if (field.type === 'host') return { name: hostProfile.host, dispatch: hostProfile.dispatch };
  if (field.type === 'skill') return values.enabled === 'true' ? { enabled: true, ...(values.path.trim() ? { path: values.path.trim() } : {}) } : { enabled: false };
  if (field.type === 'positive-integer') {
    const text = values.value.trim();
    const value = /^[0-9]+$/.test(text) ? Number(text) : null;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${field.label}需要填写正整数。`);
    return value;
  }
  return values.value.trim();
}

const hostIssueNames = { 'model-not-detected': '模型未在本宿主检测到', 'effort-missing': '缺少该模型需要的推理强度', 'effort-not-supported': '该模型在本宿主不支持此推理强度', 'dispatch-unavailable': '本宿主没有检测到可派发子代理的工具', 'model-selection-unavailable': '本宿主不能为子代理选择模型，需改为跟随主会话' };

export function readinessMessages(inspection, queryInspection, hostProfile = null) {
  const validation = inspection?.validation;
  const check = inspection?.host_check;
  const hostState = { match: '已保存的派发方式与本次检测一致。', differs: '已保存的派发方式与本次检测不同；如已换宿主，请在“运行宿主与派发”页采用新结果。', 'not-saved': '尚未保存派发方式，可在“运行宿主与派发”页采用本次检测结果。' };
  const host = !hostProfile ? '本页没有宿主检测结果：模型需要手动填写，派发方式无法设置。请让助手先检测自身环境再生成页面。'
    : `本页依据助手对 ${hostProfile.host} 的检测（${hostProfile.detected_at}）。${check ? hostState[check.host] : ''}${check?.issues?.length ? ` 需要处理：${check.issues.map(item => `${fieldLabel(item.key)}——${item.reason || hostIssueNames[item.issue] || item.issue}${item.model ? `（${item.model}${item.reasoning_effort ? ` / ${item.reasoning_effort}` : ''}）` : ''}`).join('；')}。` : ''}`;
  const queryValidation = queryInspection?.validation;
  const queryIssues = [];
  if (queryValidation?.conflicts?.length) queryIssues.push('知识库查询模型需改为跟随主会话。');
  if (queryValidation?.missing?.length) queryIssues.push(`请为已启用的 ${queryValidation.missing.map(fieldLabel).join('、')} 填写路径。`);
  return {
    host,
    reading: validation?.conflicts?.length ? `已保存的派发方式不能为子代理选择模型，以下项目需改为“跟随主会话”后才能开始新论文：${[...new Set(validation.conflicts.map(item => fieldLabel(item.split(' ')[0])))].join('、')}。`
      : inspection?.ready ? '阅读配置已齐全，所选依赖文件可找到。' : validation?.complete ?'阅读配置已填全，但部分依赖文件还不可用。请查看检查结果，修正路径或先安排安装检测。' : `阅读还需填写：${[...new Set((validation?.missing || ['模型、目录、解析器、阅读与写作技能选择']).map(fieldLabel))].join('、')}。可分次保存，全部必填项和所选依赖就绪后才能开始新论文。`,
    query: `${queryIssues.length ? queryIssues.join('') : queryInspection?.ready ? '查询配置已就绪；未选查询模型时跟随当前会话。' : '查询配置尚未检查或存在结构错误。'} 此处未检查当前宿主的模型可用性，也未执行模型；实际查询时确认支持的模型与推理强度。`
  };
}

// Achievement steps are display-only: commands are shown as text and never run or written by the page.
const achievementNames = { achieved: '已具备（静态依据）', 'needs-apa-change': '需 APA 改代码', 'needs-setting': '需写入设置', 'needs-user-action': '需你操作', 'not-found': '已调查但未找到', unavailable: '暂无法评估' };
const actorNames = { apa: 'APA', script: '脚本', user: '你' };
const stepScopeNames = { 'current-session': '当前会话', 'new-session': '新启动的会话', instance: '宿主实例', unknown: '范围尚不明确', 'user-settings': '用户设置文件', 'project-settings': '本项目设置文件' };
const rangeText = range => {
  const unit = { tokens: 'token', ratio: '比例', percent: '百分比' }[range.unit] || range.unit || '未知单位';
  const min = Number.isFinite(range.min) ? range.min : null;
  const max = Number.isFinite(range.max) ? range.max : null;
  if (min !== null && max !== null) return `${min}–${max} ${unit}`;
  if (max !== null) return `不超过 ${max} ${unit}；下限未知`;
  if (min !== null) return `不小于 ${min} ${unit}；上限未知`;
  return `范围未知（${unit}）`;
};

export function renderThresholdSetting(document, container) {
  const label = document.createElement('label');
  label.textContent = '压缩阈值（token 整数）';
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.name = 'threshold-threshold_compaction';
  input.value = '';
  label.append(input);
  const error = document.createElement('p');
  error.className = 'hint error';
  error.hidden = true;
  input.addEventListener('input', () => {
    const raw = input.value.trim();
    const value = /^[0-9]+$/.test(raw) ? Number(raw) : null;
    error.textContent = raw && (!Number.isSafeInteger(value) || value < 1) ? '请输入正的安全整数 token 数。' : '';
    error.hidden = !error.textContent;
  });
  container.append(label, error);
}

function renderAchievement(make, check) {
  const { achievement } = check;
  const box = make('div');
  box.className = 'achievement';
  box.append(make('p', `达成方式（${achievementNames[achievement.state] || achievement.state}）：${achievement.summary}`));
  if (Array.isArray(check.apa_support) && check.apa_support.length) box.append(make('p', `APA 自身规则：${check.apa_support.join('；')}`));
  const steps = Array.isArray(achievement.steps) ? achievement.steps : [];
  if (steps.length) {
    const list = make('ol');
    for (const step of steps) {
      const entry = make('li');
      entry.append(make('p', `【${actorNames[step.actor] || step.actor}】${step.instruction}`));
      if (step.range) entry.append(make('p', `参数范围：${rangeText(step.range)}。`));
      if (step.adapter_id) entry.append(make('p', `本地补丁：${step.adapter_id}`));
      if (step.command) {
        const line = make('p', '命令：');
        const code = make('code', step.command);
        line.append(code);
        entry.append(line);
      }
      entry.append(make('p', `作用范围：${stepScopeNames[step.scope] || step.scope}；${step.persistent ? '持久保存' : '不持久保存'}。确认方法：${step.verify}`));
      if (step.evidence?.length) {
        const evidence = make('ul');
        for (const item of step.evidence) evidence.append(make('li', `${item.source}：${item.reference}`));
        entry.append(make('p', '步骤依据：'), evidence);
      }
      list.append(entry);
    }
    box.append(list);
  }
  return box;
}

// Handling choices per issue category; page-choice items are answered by the matching setting instead.
export const issueChoiceOptions = {
  investigate: { investigate: '请助手继续调查，补查后重新生成本页', defer: '暂缓，先不处理' },
  authorize: { prepare: '请助手准备精确预览，我确认后再执行', defer: '暂缓，保持现状' },
  'known-limit': { investigate: '请助手继续调查，补查后重新生成本页', 'accept-limit': '接受限制，暂不使用这项能力' }
};

// Where a page-choice issue is answered; the page offers the actual options there.
function issueChoiceLocation(item) {
  if (['differs', 'missing', 'science_recovery'].includes(item.subject) || item.id.startsWith('page-choice:host')) return '在“完善配置 → 运行宿主与派发”页选择：采用本次检测结果，或不勾选以保留已保存的声明（相关能力保持受阻）。';
  const field = fields.find(entry => entry.key === item.subject.split(':')[0]);
  const page = field && setupPages.find(entry => entry.id === field.group);
  return page ? `在“完善配置 → ${page.title}”页填写“${field.label}”。` : '在“完善配置”中对应的设置项选择。';
}

// Issues left after the agent's investigation, each with how it can be handled; returns the chosen handling.
export function renderSetupIssues(document, container, issues, { onChange = () => {} } = {}) {
  const make = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const selects = [];
  if (Array.isArray(issues)) issues = issues.filter(item => item.subject !== 'threshold_compaction');
  if (!Array.isArray(issues) || !issues.length) {
    container.append(make('p', '自检没有遗留问题。'));
    return () => ({});
  }
  container.append(make('p', '每项都可选择处理方式。所选处理随“完善配置”的结果 JSON 交给助手，不写入个人配置；未选择的项保持现状。'));
  const groups = [['investigate', '仍待调查'], ['page-choice', '需要在本页选择'], ['authorize', '已与助手讨论的授权事项'], ['known-limit', '已知限制']];
  for (const [category, title] of groups) {
    const items = issues.filter(item => item.category === category);
    if (!items.length) continue;
    const list = make('ul');
    for (const item of items) {
      const entry = make('li', category === 'authorize' ? `${item.summary}（已与助手讨论）` : item.summary);
      if (category === 'page-choice') entry.append(make('p', `处理：${issueChoiceLocation(item)}`));
      else {
        const label = make('label', '处理方式：');
        const select = make('select');
        select.name = 'issue-choice';
        for (const [value, text] of [['', '暂不决定'], ...Object.entries(issueChoiceOptions[category])]) { const option = make('option', text); option.value = value; select.append(option); }
        select.value = '';
        select.addEventListener('change', onChange);
        label.append(select); entry.append(label);
        selects.push([item.id, select]);
      }
      list.append(entry);
    }
    container.append(make('h4', title), list);
  }
  return () => Object.fromEntries(selects.filter(([, select]) => select.value).map(([id, select]) => [id, select.value]));
}

// Reported capabilities are informational; they never enter the user's configuration operation.
export function renderCapabilityCheck(document, container, report) {
  if (Array.isArray(report?.checks)) report = { ...report, checks: report.checks.filter(check => check.id !== 'threshold_compaction') };
  const make = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  if (!report || !Array.isArray(report.checks) || report.checks.length === 0) {
    container.append(make('p', '尚未检测宿主能力。请让助手检测当前宿主并重新生成本页。'));
    return;
  }
  const statusNames = { detected: '已发现实现方式', conditional: '方式已发现，条件待核实', blocked: '当前方式受阻', unsupported: '不支持', unknown: '尚不明确' };
  const scopeNames = { 'current-session': '当前会话', 'new-session': '新启动的会话', instance: '宿主实例', unknown: '范围尚不明确' };
  container.append(make('p', `宿主：${report.host || '未确定'}；检测时间：${report.detected_at || '未记录'}。实际运行验证：${report.runtime_validation === 'not_run' ? '未运行' : report.runtime_validation || '未知'}。`));
  const counts = Object.entries(statusNames).map(([status, name]) => [name, report.checks.filter(check => check.status === status).length]).filter(([, count]) => count);
  container.append(make('p', `共 ${report.checks.length} 项：${counts.map(([name, count]) => `${name} ${count}`).join('，')}。`));
  if (Array.isArray(report.adapters) && report.adapters.length) {
    const section = make('section');
    section.append(make('h3', '本地补丁声明'));
    for (const adapter of report.adapters) {
      const item = make('div');
      const adapterStatus = { available: '可用（available）', blocked: '受阻（blocked）' }[adapter.status] || adapter.status;
      item.append(make('p', `${adapter.id}；所有者：${adapter.owner}；宿主：${adapter.host}；根目录：${adapter.root}；静态状态：${adapterStatus}。`));
      if (adapter.entrypoints?.length) item.append(make('p', `入口：${adapter.entrypoints.join('；')}`));
      if (adapter.issues?.length) item.append(make('p', `问题：${adapter.issues.join('；')}`));
      if (adapter.evidence?.length) {
        const evidence = make('ul');
        for (const source of adapter.evidence) evidence.append(make('li', `${source.source}：${source.reference}`));
        item.append(make('p', '补丁依据：'), evidence);
      }
      section.append(item);
    }
    container.append(section);
  }
  for (const check of report.checks) {
    // Status and method stay visible alongside the supporting details.
    const item = make('article');
    item.className = `capability capability-${check.status}`;
    item.append(make('h3', `${check.label}：${statusNames[check.status] || check.status}`));
    item.append(make('p', `检测到的方式：${check.method || '尚未确定'}。影响范围：${scopeNames[check.scope] || check.scope || '尚不明确'}。`));
    if (check.achievement) item.append(renderAchievement(make, check));
    const more = make('details');
    more.append(make('summary', '限制、下一步与检测依据'));
    if (check.limitations?.length) more.append(make('p', `限制：${check.limitations.join('；')}。`));
    if (check.next_check) more.append(make('p', `下一步：${check.next_check}`));
    if (check.evidence?.length) {
      const list = make('ul');
      for (const evidence of check.evidence) list.append(make('li', `${evidence.source}：${evidence.reference}`));
      more.append(make('p', '检测依据：'), list);
    }
    item.append(more);
    container.append(item);
  }
}

export function resolveInProject(repoRoot, value) {
  if (!value) return '';
  if (!repoRoot || /^([A-Za-z]:[\\/]|[\\/])/.test(value)) return value;
  const separator = repoRoot.includes('\\') ? '\\' : '/';
  return `${repoRoot.replace(/[\\/]+$/, '')}${separator}${value.replace(/^\.[\\/]/, '').replace(/[\\/]+/g, separator)}`;
}

export function mountApaSetup(document, snapshot, inspection, queryInspection, hostProfile = null, repoRoot = null, setupDefaults = null) {
  if (repoRoot) snapshot = { ...snapshot, repo_root: repoRoot };
  const byId = id => document.getElementById(id);
  const make = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const controls = [];
  const display = describeValue;
  const addInput = (parent, label, name, value = '', options, labels = optionNames) => {
    const wrapper = make('label', label);
    const input = make(options ? 'select' : 'input');
    input.name = name;
    if (options) for (const option of options) { const node = make('option', labels[option] || optionNames[option] || option); node.value = option; input.append(node); }
    else input.type = 'text';
    input.value = value;
    wrapper.append(input);
    parent.append(wrapper);
    return input;
  };
  byId('current').textContent = serializePayload(snapshot.config);
  byId('project-root').textContent = repoRoot || '未记录（请让助手以已确认的项目路径重新生成本页）';
  byId('location').textContent = `配置文件${snapshot.exists ? '已读取' : '尚未保存'}：${snapshot.path || 'config/apa.local.json'}`;
  const readiness = readinessMessages(inspection, queryInspection, hostProfile);
  const dispatchCheck = inspection?.reading_preflight?.checks?.find(check => check.id === 'dispatch');
  byId('host-readiness').textContent = dispatchCheck?.argument_coverage?.status === 'blocked'
    ? `${readiness.host} 派发参数检查受阻。${dispatchCheck.reason}`
    : readiness.host;
  byId('readiness').textContent = readiness.reading;
  byId('query-readiness').textContent = readiness.query;
  const issueChoices = renderSetupIssues(document, byId('setup-issues'), inspection?.setup_issues ?? [], { onChange: () => clearResult('edit') });
  renderCapabilityCheck(document, byId('capability-check'), inspection?.capability_check);
  renderThresholdSetting(document, byId('threshold-pick'));
  byId('threshold-step').hidden = !byId('threshold-pick').children.length;
  const dependencies = inspection?.dependencies || [];
  const dependencyStatus = { available: '文件或目录可找到', missing: '未找到，请检查路径或安装情况', 'wrong-type': '路径类型不符，请检查填的是文件还是目录', unavailable: '暂时无法读取' };
  byId('dependencies').textContent = dependencies.length ? dependencies.map(item => `${fieldLabel(item.key)}：${dependencyStatus[item.status] || item.status}\n${item.path || ''}`).join('\n\n') : '尚无可检查的依赖路径。填写解析器和已启用技能的位置后，由助手回读检查。';
  const installControls = {};
  if (setupDefaults) for (const [id, name] of Object.entries(installationOptions)) {
    const label = make('label', name);
    const input = make('input'); input.type = 'checkbox'; input.name = `install-${id}`; input.checked = true;
    input.addEventListener('change', () => clearResult('edit'));
    label.prepend(input); byId('installation-options').append(label);
    installControls[id] = input;
  }
  const containers = {};
  const hostApi = setupDefaults?.hostApi ?? null;
  const hostApiOptions = new Map((hostApi?.candidates ?? []).filter(item => item.status === 'conditional').map(item => [hostApiKey(item), hostApiLabel(item)]));
  const groupElements = {};
  for (const group of groups) {
    const container = make(group.collapsed ? 'details' : 'div', undefined, 'field-group');
    container.append(make(group.collapsed ? 'summary' : 'h3', group.title));
    container.append(make('p', group.help, 'group-help'));
    if (group.id === 'models') {
      container.append(make('p', modelGroupSummary, 'strength-summary'));
      if (hostApi) {
        container.append(make('p', '宿主 API 模型。已核对映射的选项可在首个获批正式任务验证。开始前按实际角色检查独立上下文、文件和产物权限，结果与图表还需原页读图和资源处理，翻译还需分段续接。主会话继续使用原模型。', 'hint'));
        container.append(make('p', '需要登记模型或更新凭据时，请先查看宿主设置的目标和差异，确认应用并回读后重新生成此页。', 'hint'));
        const legacyRoles = [...scienceRoles, ...writingRoles].filter(role => {
          const models = snapshot.config.models;
          const current = scienceRoles.includes(role) ? models?.overrides?.[role] ?? models?.science : models?.roles?.[role];
          return current?.mode === 'external-api';
        });
        if (legacyRoles.length) {
          container.append(make('p', `当前沿用旧 API 执行器的角色：${legacyRoles.map(role => roleNames[role]).join('、')}。选择整组或单个角色的“由宿主创建 API 模型子代理”后可预览迁移。`, 'hint'));
        }
        for (const item of [...hostApi.missing, ...hostApi.candidates.filter(item => item.status !== 'conditional')]) {
          container.append(make('p', `${item.model ? hostApiLabel(item) : item.provider}：${item.reason}`, 'hint'));
        }
      }
    }
    const grid = make('div', undefined, 'fields'); container.append(grid);
    byId(group.location ? 'location-fields' : 'fields').append(container); containers[group.id] = grid; groupElements[group.id] = container;
  }
  // Mode, model and reasoning-effort controls shared by single role rows and group rows.
  const externalApi = setupDefaults?.externalApi ?? null;
  const addModelInputs = (row, name, current, roles = []) => {
    const inputs = {};
    const inherits = hostProfile?.dispatch?.model_argument === null;
    const api = current?.mode === 'external-api' ? current : undefined;
    const allowsApi = externalApi && name !== 'models.query' && (externalApi.models.length > 0 || api);
    const allowsHostApi = hostApiOptions.size > 0 && name !== 'models.query';
    if (inherits) row.append(make('p', `${hostProfile.host} 的常规派发沿用主会话的模型和推理强度。`, 'hint'));
    const modes = inherits ? ['', 'follow-main'] : ['', 'explicit', 'follow-main'];
    if (allowsApi) modes.push('external-api');
    if (allowsHostApi) modes.push('host-api');
    inputs.mode = addInput(row, '选择方式', `${name}-mode`, current?.mode || (current?.model ? 'explicit' : ''), modes, { ...optionNames, 'external-api': '通过 API 执行', 'host-api': '由宿主创建 API 模型子代理' });
    const native = ['external-api', 'host-api'].includes(current?.mode) ? undefined : current;
    if (hostProfile?.models?.length) {
      const detected = hostProfile.models.map(item => item.model);
      const extra = native?.model && !detected.includes(native.model) ? [native.model] : [];
      inputs.model = addInput(row, '模型（来自本宿主检测结果）', `${name}-model`, native?.model || '', ['', ...detected, ...extra], { '': '请选择…', ...Object.fromEntries(extra.map(model => [model, `${model}（当前值，本宿主未检测到）`])) });
    } else {
      inputs.model = addInput(row, '模型标识（填写当前宿主实际支持的名称）', `${name}-model`, native?.model || '');
      inputs.model.placeholder = '没有检测结果时手动填写；不限定 GPT';
    }
    inputs.effort = addInput(row, '推理强度', `${name}-effort`, native?.reasoning_effort || '', ['', ...EFFORTS]);
    if (allowsHostApi) {
      const savedChoice = current?.mode === 'host-api' ? hostApiKey(current) : '';
      inputs.hostApiChoice = addInput(row, '服务、模型及可选档位', `${name}-host-api-choice`, hostApiOptions.has(savedChoice) ? savedChoice : '',
        ['', ...hostApiOptions.keys()], { '': optionNames[''], ...Object.fromEntries(hostApiOptions) });
    }
    let refreshApiEfforts = () => {};
    let apiHint;
    if (allowsApi) {
      const ids = externalApi.models.map(item => item.id);
      const saved = api?.model && !ids.includes(api.model) ? [api.model] : [];
      inputs.apiModel = addInput(row, 'API 模型', `${name}-api-model`, api?.model || '', ['', ...ids, ...saved],
        { '': optionNames[''], ...Object.fromEntries(saved.map(model => [model, `${model}（已保存）`])) });
      inputs.apiEffort = addInput(row, 'API 推理档位', `${name}-api-effort`, api?.reasoning_effort || '', ['']);
      if (roles.includes('results') || roles.some(role => externalApi.roleLimits?.[role])) {
        apiHint = make('p', undefined, 'hint');
        row.append(apiHint);
      }
      refreshApiEfforts = () => {
        const efforts = apiModelFor(externalApi, inputs.apiModel.value, api)?.efforts ?? [];
        const keep = inputs.apiEffort.value;
        const labels = { observed: '已实测', declared: '接口声明', saved: '已保存' };
        const placeholder = make('option', optionNames['']);
        placeholder.value = '';
        inputs.apiEffort.replaceChildren(placeholder, ...efforts.map(({ value, status }) => {
          const node = make('option', `${optionNames[value] || value}（${labels[status]}）`);
          node.value = value;
          return node;
        }));
        inputs.apiEffort.value = efforts.some(item => item.value === keep) ? keep : '';
      };
      inputs.apiModel.addEventListener('change', refreshApiEfforts);
      refreshApiEfforts();
      inputs.apiEffort.value = api?.reasoning_effort || '';
    }
    const refreshEfforts = () => {
      const options = effortOptionsFor(hostProfile, inputs.model.value.trim());
      const keep = inputs.effort.value;
      const list = options ?? EFFORTS;
      inputs.effort.replaceChildren(...['', ...list].map(option => { const node = make('option', optionNames[option] || option); node.value = option; return node; }));
      inputs.effort.value = list.includes(keep) ? keep : '';
      inputs.effort.parentElement.hidden = inherits || ['external-api', 'host-api'].includes(inputs.mode.value) || options !== null && options.length === 0;
    };
    inputs.model.addEventListener('change', refreshEfforts);
    inputs.model.addEventListener('input', refreshEfforts);
    refreshEfforts();
    if (inherits) { inputs.model.parentElement.hidden = true; inputs.effort.parentElement.hidden = true; }
    const syncModel = selected => {
      const api = inputs.mode.value === 'external-api';
      const hosted = inputs.mode.value === 'host-api';
      inputs.mode.disabled = !selected;
      inputs.model.disabled = inputs.effort.disabled = !selected || inputs.mode.value !== 'explicit';
      inputs.model.parentElement.hidden = api || hosted || inherits;
      inputs.effort.parentElement.hidden = api || hosted || inherits || effortOptionsFor(hostProfile, inputs.model.value.trim())?.length === 0;
      if (allowsHostApi) {
        inputs.hostApiChoice.disabled = !selected || !hosted;
        inputs.hostApiChoice.parentElement.hidden = !hosted;
      }
      if (allowsApi) {
        const model = apiModelFor(externalApi, inputs.apiModel.value, current);
        const hasEffort = Boolean(model?.efforts.length);
        inputs.apiModel.disabled = !selected || !api;
        inputs.apiModel.parentElement.hidden = !api;
        inputs.apiEffort.disabled = !selected || !api || !hasEffort;
        inputs.apiEffort.parentElement.hidden = !api || !hasEffort;
        if (apiHint) {
          const limits = roles.map(role => externalApi.roleLimits?.[role]).filter(Boolean);
          if (roles.includes('results') && !externalApi.roleLimits?.results && model?.imageInput === false) {
            limits.push('结果与图表需要可接收图像的模型。');
          }
          apiHint.textContent = limits.join(' ');
          apiHint.hidden = !selected || !api || !limits.length;
        }
      }
    };
    return { inputs, refreshEfforts, refreshApiEfforts, syncModel };
  };
  const groupControls = [];
  // One row per model group: the choice is written to every key of the group when previewed.
  for (const group of modelGroups) {
    const row = make('fieldset');
    const selected = make('input'); selected.type = 'checkbox'; selected.setAttribute('aria-label', `修改 ${group.title}组`);
    const toggleLabel = make('label', `${group.title} · 修改此组`);
    toggleLabel.prepend(selected); const legend = make('legend'); legend.append(toggleLabel); row.append(legend);
    row.append(make('p', `相对强度：${group.strength}`, 'strength'));
    row.append(make('p', group.help, 'field-help'));
    row.append(make('p', `组内角色：${group.roles.map(role => roleNames[role]).join('、')}。${groupWrites[group.id]}`, 'hint'));
    row.append(make('p', `当前：${describeGroupCurrent(snapshot.config, group)}`, 'hint'));
    const current = groupCurrent(snapshot.config, group);
    const { inputs, refreshEfforts, syncModel } = addModelInputs(row, `group-${group.id}`, current.uniform ? current.value : undefined, group.roles);
    const sync = () => syncModel(selected.checked);
    selected.addEventListener('change', sync);
    for (const input of Object.values(inputs)) input.addEventListener('change', sync);
    sync(); containers.models.append(row); groupControls.push({ group, selected, inputs, refreshEfforts });
  }
  for (const field of fields) {
    if (field.groupOnly) continue;
    const defaultWritingSkill = setupDefaults && field.group === 'skills';
    const row = make('fieldset');
    const legend = make('legend');
    const toggleLabel = make('label', defaultWritingSkill ? field.label : `${field.label} · 修改此项`);
    const selected = make('input'); selected.type = 'checkbox'; selected.setAttribute('aria-label', `修改 ${field.label}`);
    if (defaultWritingSkill) selected.checked = true;
    else toggleLabel.prepend(selected);
    legend.append(toggleLabel); row.append(legend);
    const current = getValue(snapshot.config, field.key);
    row.append(make('p', field.help, 'field-help'));
    row.append(make('p', `当前：${current === undefined && scienceRoles.includes(field.role) ? '沿用专项分析组的共同模型，无需单独填写' : display(current, field.key)}`, 'hint'));
    const inputs = {};
    let modelInputs;
    let refreshEfforts = () => {};
    let refreshApiEfforts = () => {};
    let syncModel;
    if (field.type === 'host') {
      if (hostProfile?.dispatch) {
        row.append(make('p', `本次检测：${describeDispatch(hostProfile.host, hostProfile.dispatch)}`, 'hint'));
        inputs.value = addInput(row, '派发方式', field.key, '', ['', 'detected'], { '': '请选择…', detected: '采用本次检测结果' });
      } else {
        row.append(make('p', hostProfile ? '本次检测没有找到可派发子代理的工具，无法设置此项。' : '没有宿主检测结果，无法设置此项。请让助手先检测自身环境，再重新生成页面。', 'hint'));
        selected.disabled = true;
      }
    } else if (field.type === 'model') {
      ({ inputs: modelInputs, refreshEfforts, refreshApiEfforts, syncModel } = addModelInputs(row, field.key, current, field.role ? [field.role] : []));
      Object.assign(inputs, modelInputs);
    } else if (field.type === 'skill') {
      if (defaultWritingSkill) {
        const label = make('label', `使用 ${field.label}`);
        inputs.enabled = make('input'); inputs.enabled.type = 'checkbox'; inputs.enabled.name = `${field.key}-enabled`;
        inputs.enabled.checked = current?.enabled ?? true;
        label.prepend(inputs.enabled); row.append(label);
      } else {
        inputs.enabled = addInput(row, '是否使用', `${field.key}-enabled`, current?.enabled === undefined ? '' : String(current.enabled), ['', 'true', 'false']);
      }
      inputs.path = addInput(row, 'SKILL.md 文件路径（启用时必填）', `${field.key}-path`, current?.path || (defaultWritingSkill ? setupDefaults.skillPaths[field.label] : ''));
      inputs.path.placeholder = '填写实际 SKILL.md 文件，不是它所在的文件夹';
    } else inputs.value = addInput(row, field.label, field.key, current ?? '', field.options ? ['', ...field.options] : undefined, field.optionNames);
    if (field.type === 'text' && groups.find(group => group.id === field.group)?.location) {
      const actual = make('p', undefined, 'hint');
      const showActual = () => { actual.textContent = inputs.value.value.trim() ? `实际位置：${resolveInProject(repoRoot, inputs.value.value.trim())}` : '未填写；按说明使用默认或派生位置。'; };
      inputs.value.addEventListener('input', showActual); showActual(); row.append(actual);
    }
    const sync = () => {
      if (syncModel) return syncModel(selected.checked);
      for (const [key, input] of Object.entries(inputs)) input.disabled = !selected.checked || (field.type === 'skill' && key === 'path' && !(defaultWritingSkill ? inputs.enabled.checked : inputs.enabled.value === 'true'));
    };
    selected.addEventListener('change', sync);
    for (const input of Object.values(inputs)) input.addEventListener('change', sync);
    sync(); containers[field.group].append(row); controls.push({ field, selected, inputs, refreshEfforts, refreshApiEfforts });
  }
  const main = document.querySelector('main');
  const edit = byId('edit');
  const navigation = document.querySelector('nav');
  const pageHost = make('div', undefined, 'wizard-pages');
  const startPage = (id, ...children) => { const page = make('div'); page.id = id; page.append(...children); pageHost.append(page); };
  startPage('project', document.querySelector('header'), byId('project-step'));
  startPage('locations', byId('locations-step'));
  startPage('functions', byId('function-menu'), byId('start-title').closest('section'), document.querySelector('aside'));
  for (const group of groups.filter(group => !group.collapsed && !group.location)) {
    const page = make('section'); page.id = group.id; page.hidden = true;
    if (group.id === 'models') page.append(edit.querySelector('.explanation'));
    page.append(groupElements[group.id]);
    page.append(make('p', '勾选“修改此项”（角色模型页另有“修改此组”）后填写；未勾选项目保留原值。预览会合并各页已选修改，不会直接应用设置。', 'hint'));
    if (group.id === 'models') page.append(groupElements.roles);
    const previewButton = make('button', '预览全部已选修改'); previewButton.type = 'button'; previewButton.dataset.preview = 'patch'; page.append(previewButton);
    pageHost.append(page);
  }
  for (const id of ['import-section', 'remove', 'export-section', 'edit-result', 'remove-result', 'export-result']) { byId(id).hidden = true; pageHost.append(byId(id)); }
  edit.remove();
  navigation.replaceChildren();
  const buttons = setupPages.map(page => { const button = make('button', page.title, 'secondary'); button.type = 'button'; navigation.append(button); return button; });
  navigation.setAttribute('aria-label', '配置分页，可直接跳转');
  const pager = make('div', undefined, 'wizard-pager');
  const previous = make('button', '上一步', 'secondary'); previous.type = 'button';
  const status = make('h1'); status.id = 'page-status'; status.tabIndex = -1; status.setAttribute('aria-live', 'polite');
  const next = make('button', '下一步', 'secondary'); next.type = 'button';
  pager.append(previous, status, next);
  const homeButton = make('button', '返回选择其他功能', 'secondary'); homeButton.type = 'button'; homeButton.id = 'return-home';
  main.prepend(homeButton, pager, navigation); main.append(pageHost);
  let autoPreview = () => {};
  const pageNavigator = createSetupNavigator({ pages: setupPages.map(page => ({ ...page, element: byId(page.id) })), buttons, status, previous, next,
    onChange: page => { pager.hidden = !page.flow; navigation.hidden = !page.flow; homeButton.hidden = !page.flow; if (page.flow) { pager.scrollIntoView({ block: 'start' }); status.focus({ preventScroll: true }); } else main.scrollIntoView?.({ block: 'start' }); autoPreview(page); } });
  homeButton.addEventListener('click', () => pageNavigator.home());
  // The function menu is reachable only after the user confirms the project folder shown on the first page.
  byId('project-confirm').addEventListener('change', () => { byId('project-continue').disabled = !byId('project-confirm').checked; });
  byId('project-continue').addEventListener('click', () => { if (byId('project-confirm').checked) pageNavigator.home('locations'); });
  byId('locations-back').addEventListener('click', () => pageNavigator.home('project'));
  byId('locations-continue').addEventListener('click', () => pageNavigator.home('functions'));
  byId('functions-back').addEventListener('click', () => pageNavigator.home('project'));
  for (const flow of Object.keys(flowNames)) byId(`enter-${flow}`).addEventListener('click', () => pageNavigator.enter(flow));
  const syncNatureSupport = (set, force = false) => {
    const keys = natureSkills.map(name => `writing_skills.${name}`);
    if (!setupDefaults || !force && !keys.some(key => Object.hasOwn(set, key))) return;
    const enabled = keys.some(key => (set[key] ?? getValue(snapshot.config, key))?.enabled);
    const current = getValue(snapshot.config, sharedSkillKey);
    const value = enabled
      ? { enabled, path: set[sharedSkillKey]?.path || current?.path || setupDefaults.skillPaths['nature-shared'] }
      : { enabled };
    if (JSON.stringify(current) !== JSON.stringify(value)) set[sharedSkillKey] = value;
    else delete set[sharedSkillKey];
  };
  const verifyHostApiHost = set => {
    if (!Object.values(set).some(value => value?.mode === 'host-api')) return;
    if (hostProfile?.dispatch) {
      const detected = { name: hostProfile.host, dispatch: hostProfile.dispatch };
      const matchesDetection = host => JSON.stringify(host) === JSON.stringify(detected);
      if (set.host ? matchesDetection(set.host) : inspection?.host_check?.host === 'match' || matchesDetection(snapshot.config.host)) return;
    }
    throw new Error('保存宿主 API 模型前，请在“运行宿主与派发”页采用本次检测的派发方式。');
  };
  const collect = () => {
    const set = {};
    const roleSelections = {};
    const companionSkills = [];
    for (const { field, selected, inputs } of controls) {
      if (!selected.checked) continue;
      const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
      if (setupDefaults && field.group === 'skills') {
        values.enabled = String(inputs.enabled.checked);
        if (inputs.enabled.checked) {
          if (!values.path.trim()) throw new Error(`请填写已选写作指导 ${field.label} 的 SKILL.md 路径。`);
          companionSkills.push(field.label);
        }
      }
      if (field.type === 'model') { roleSelections[field.key] = values; continue; }
      if ((field.type === 'skill' && !values.enabled) || (field.type !== 'skill' && !values.value.trim())) throw new Error(`请填写已选择的 ${field.label}；需要清除时使用去除配置。`);
      const value = fieldValue(field, values, hostProfile);
      if (JSON.stringify(getValue(snapshot.config, field.key)) !== JSON.stringify(value)) set[field.key] = value;
    }
    syncNatureSupport(set, true);
    const groupSelections = Object.fromEntries(groupControls.filter(item => item.selected.checked).map(({ group, inputs }) => [group.id, Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]))]));
    Object.assign(set, collectModelSet({ config: snapshot.config, hostProfile, externalApi, hostApi, groupSelections, roleSelections }));
    verifyHostApiHost(set);
    const hostSettings = thresholdHostSetting(thresholdInput()?.value, inspection?.capability_check?.host || hostProfile?.host);
    const installation = setupDefaults ? {
      ...Object.fromEntries(Object.entries(installControls).map(([id, input]) => [id, input.checked])),
      companion_skills: companionSkills
    } : null;
    return createOperation(snapshot, { set, hostSettings, issueChoices: issueChoices(), installation });
  };
  const thresholdInput = () => document.querySelector('input[name="threshold-threshold_compaction"]');
  thresholdInput()?.addEventListener('input', () => clearResult('edit'));
  const results = createSetupResults();
  const resultElement = (flow, id) => byId(`${flow}-${id}`);
  const clearResult = flow => {
    results.clear(flow);
    resultElement(flow, 'payload').value = '';
    resultElement(flow, 'change-summary').replaceChildren();
    resultElement(flow, 'next-step').textContent = '';
    resultElement(flow, 'download').disabled = true; resultElement(flow, 'copy').disabled = true;
    resultElement(flow, 'message').textContent = '尚未生成当前选择的结果，请重新生成预览。';
  };
  const preview = (flow, value) => {
    results.set(flow, value);
    resultElement(flow, 'payload').value = serializePayload(value);
    const backup = value.schema_version === 'apa-config-export-1.0';
    const changes = describeChanges(snapshot, value);
    resultElement(flow, 'change-summary').replaceChildren(...changes.map(change => make('li', change)));
    resultElement(flow, 'message').textContent = backup ? '已生成配置备份，尚未下载。' : changes.length ? `已生成${value.action === 'remove' ? '去除' : '修改'}操作，共 ${changes.length} 项。配置尚未生效。` : '没有选中任何变化，当前配置将保持不变。';
    resultElement(flow, 'next-step').textContent = backup ? '下一步：取一个便于辨认的文件名并下载保存。备份用于以后导入，不需要让助手直接执行；也可以复制内容自行保存。' : '下一步：检查上述变化。下载文件后把完整路径交给助手，并说“请应用这份配置”；或复制下面的完整内容粘贴给助手，提出同一请求。助手应用并回读后，设置才生效。';
    resultElement(flow, 'download').disabled = false; resultElement(flow, 'copy').disabled = false;
    pageNavigator.show(`${flow}-result`);
    byId(`${flow}-result`).focus({ preventScroll: true });
  };
  const guard = (flow, fn) => async () => { try { await fn(); } catch (error) { clearResult(flow); resultElement(flow, 'message').textContent = error.message; pageNavigator.show(`${flow}-result`); } };
  for (const button of document.querySelectorAll('[data-preview="patch"]')) button.addEventListener('click', guard('edit', () => { clearResult('edit'); preview('edit', collect()); }));
  for (const { selected, inputs } of [...controls, ...groupControls]) for (const input of [selected, ...Object.values(inputs)]) {
    input.addEventListener('input', () => clearResult('edit'));
    input.addEventListener('change', () => clearResult('edit'));
  }
  const leaves = flattenConfig(snapshot.config);
  for (const [key, value] of Object.entries(leaves)) {
    const label = make('label', `${fieldLabel(key)}：${display(value, key)}`); const input = make('input'); input.type = 'checkbox'; input.value = key; input.name = 'remove-field'; label.prepend(input); byId('remove-fields').append(label);
  }
  const syncRemove = () => { byId('remove-fields').disabled = byId('remove-all').checked; };
  byId('remove-all').addEventListener('change', () => { syncRemove(); clearResult('remove'); }); syncRemove();
  byId('remove-fields').addEventListener('change', () => clearResult('remove'));
  byId('generate-remove').addEventListener('click', guard('remove', () => {
    clearResult('remove');
    const all = byId('remove-all').checked;
    const remove = [...document.querySelectorAll('[name="remove-field"]:checked')].map(input => input.value);
    byId('removal-preview').textContent = serializePayload(all ? leaves : Object.fromEntries(remove.map(key => [key, leaves[key]])));
    preview('remove', createOperation(snapshot, { action: 'remove', all, remove }));
  }));
  byId('export').addEventListener('click', guard('export', () => preview('export', { schema_version: 'apa-config-export-1.0', answers: snapshot.config })));
  // Jumping straight to a result page generates it from the current selections, once per visit, so failures do not retrigger.
  const generators = { edit: () => document.querySelector('[data-preview="patch"]').click(), remove: () => byId('generate-remove').click(), export: () => byId('export').click() };
  const attempted = new Set();
  autoPreview = page => {
    if (!page.id.endsWith('-result')) { attempted.clear(); return; }
    if (attempted.has(page.flow) || results.get(page.flow).payload) return;
    attempted.add(page.flow); generators[page.flow]();
  };
  for (const flow of Object.keys(flowNames)) {
    resultElement(flow, 'filename').addEventListener('input', () => { results.get(flow).filename = resultElement(flow, 'filename').value; });
    resultElement(flow, 'download').addEventListener('click', guard(flow, () => {
      const payload = results.get(flow).payload;
      if (!payload) throw new Error('请先生成并审阅操作或导出。');
      const name = results.get(flow).filename.trim(); if (!name || /[\\/:*?"<>|]/.test(name)) throw new Error('请填写不含路径符号的文件名。');
      const url = URL.createObjectURL(new Blob([serializePayload(payload)], { type: 'application/json' }));
      const link = make('a'); link.href = url; link.download = name.endsWith('.json') ? name : `${name}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    resultElement(flow, 'copy').addEventListener('click', guard(flow, async () => {
      const payload = results.get(flow).payload;
      if (!payload) throw new Error('请先生成操作或导出。');
      if (await copySetupPayload(payload)) { resultElement(flow, 'message').textContent = '已复制完整 JSON。'; return; }
      resultElement(flow, 'payload-details').open = true; resultElement(flow, 'payload').focus(); resultElement(flow, 'payload').select(); resultElement(flow, 'message').textContent = '浏览器未允许剪贴板访问；完整 JSON 已选中，请按 Ctrl+C（macOS 为 Command+C）。';
    }));
  }
  byId('import-file').addEventListener('change', guard('edit', async () => {
    clearResult('edit'); byId('differences').replaceChildren();
    const file = byId('import-file').files[0]; if (!file) return;
    const imported = JSON.parse(await file.text());
    if (imported.schema_version !== 'apa-config-export-1.0' || imported.answers?.schema_version !== 'apa-local-config-1.0') throw new Error('请选择 APA 配置导出文件；操作文件不能作为导出导入。');
    const unknown = unknownConfigKeys(imported.answers);
    if (unknown.length) throw new Error(`导出含未知字段：${unknown.join('、')}`);
    for (const [key, value] of Object.entries(flattenConfig(imported.answers))) {
      if (value?.mode === 'host-api') {
        const recognized = key !== 'models.query' && (hostApiOptions.has(hostApiKey(value)) || JSON.stringify(value) === JSON.stringify(getValue(snapshot.config, key)));
        if (!recognized || Object.keys(value).some(field => !['mode', 'provider', 'model', 'reasoning_effort'].includes(field))) {
          throw new Error('导入的宿主 API 模型缺少本次核对的映射或包含无效字段。');
        }
      }
      if (value?.mode !== 'external-api') continue;
      const option = externalApi && key !== 'models.query' ? externalApi : null;
      if (!option || value.provider !== option.provider) throw new Error('此页尚未开启该外部 API 的角色设置。');
      if (!validExternalApiBackup(value, option)) throw new Error('导入的外部 API 设置含无效字段。');
    }
    byId('differences').replaceChildren();
    const differences = configDifferences(snapshot.config, imported.answers);
    if (!differences.length) byId('differences').append(make('p', '备份中的项目与当前设置一致，无需导入变化。'));
    for (const difference of differences) {
      const label = make('label', `${fieldLabel(difference.key)}：${display(difference.before, difference.key)} → ${display(difference.after, difference.key)}`);
      const checkbox = make('input'); checkbox.type = 'checkbox'; checkbox.name = 'import-change'; checkbox.dataset.key = difference.key; checkbox.dataset.value = JSON.stringify(difference.after); label.prepend(checkbox); byId('differences').append(label);
    }
    for (const { field, selected, inputs, refreshEfforts, refreshApiEfforts } of controls) {
      const value = getValue(imported.answers, field.key); if (value === undefined) continue;
      if (setupDefaults && field.group === 'skills') continue;
      selected.checked = false;
      if (field.type === 'host') continue;
      if (field.type === 'model') {
        if (value.mode === 'external-api' && !Array.from(inputs.apiModel?.children ?? []).some(option => option.value === value.model)) continue;
        if (value.mode === 'host-api' && !inputs.hostApiChoice) continue;
        inputs.mode.value = value.mode || 'explicit';
        if (value.mode === 'external-api') {
          inputs.apiModel.value = value.model;
          refreshApiEfforts();
          inputs.apiEffort.value = value.reasoning_effort || '';
        } else if (value.mode === 'host-api') {
          inputs.hostApiChoice.value = hostApiKey(value);
        } else {
          inputs.model.value = value.model || '';
          refreshEfforts();
          inputs.effort.value = value.reasoning_effort || '';
        }
      }
      else if (field.type === 'skill') { inputs.enabled.value = String(value.enabled); inputs.path.value = value.path || ''; }
      else inputs.value.value = value;
      selected.dispatchEvent(new Event('change'));
    }
    resultElement('edit', 'message').textContent = '已填入导出值。请审阅前后差异，勾选要采用的变化，再生成导入补丁；未选变化保留原值。';
  }));
  byId('differences').addEventListener('change', () => clearResult('edit'));
  byId('generate-import').addEventListener('click', guard('edit', () => {
    clearResult('edit');
    const set = Object.fromEntries([...document.querySelectorAll('[name="import-change"]:checked')].map(input => [input.dataset.key, JSON.parse(input.dataset.value)]));
    syncNatureSupport(set);
    verifyHostApiHost(set);
    preview('edit', createOperation(snapshot, { set }));
  }));
  byId('suggestions').addEventListener('click', () => {
    const suggestions = { 'paths.runs': 'Eval/apa-v3/runs', 'paths.parse': 'Eval/apa-v3/parse', 'paths.candidates': 'Eval/apa-v3/reading' };
    for (const { field, selected, inputs } of controls) if (field.key in suggestions) { selected.checked = true; inputs.value.value = suggestions[field.key]; inputs.value.dispatchEvent(new Event('input')); selected.dispatchEvent(new Event('change')); }
    clearResult('edit'); resultElement('edit', 'message').textContent = '已选入示例工作目录，可继续修改；尚未写入仓库。';
  });
  main.hidden = false;
}
