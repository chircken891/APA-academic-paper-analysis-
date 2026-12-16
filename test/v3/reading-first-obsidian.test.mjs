import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { validateReadingFirstPreviewFiles } from '../../scripts/v3/reading-first-preview.mjs';
import { renderReadingFirstObsidian, repairFindingLabels } from '../../scripts/v3/reading-first-obsidian.mjs';
import { applyReadingFirstKnowledgeContent, chartRepairKnowledge } from '../../scripts/v3/reading-first-knowledge.mjs';
import { computeKnowledgeRebase } from '../../scripts/v3/reading-first-rebase.mjs';

test('a chart correction preserves other panel, body, explicit placement and method references', () => {
  const directIds = ['other-panel','body-use','placed-use','editor-use'];
  const unusedIds = ['drop-this','also-drop'];
  const ids = [...directIds,...unusedIds];
  const presentation = { visuals: [{ id:'fig', chart_types:[{knowledge_id:'other-panel'}] }],
    knowledge: ids.map(id=>({id})) };
  const view = { language:'en', sections:[{id:'methods',paragraphs:['See [prior chart](apa-knowledge:body-use).']}],
    placements:{knowledge:[{id:'placed-use',section_id:'methods'}],visuals:[{id:'fig',section_id:'methods'}]},
    knowledge_content:[
      {id:'drop-this',paragraphs:['[Second chart](apa-knowledge:also-drop)']},
      {id:'also-drop',paragraphs:['[First chart](apa-knowledge:drop-this)']},
    ] };
  const editor = { languages:{ en:{methods:[{knowledge_ids:['editor-use'],section_ids:['methods']}]}} };
  const retired=chartRepairKnowledge({presentation,views:[view],editor,removedIds:new Set(ids)});
  assert.deepEqual([...retired],unusedIds);
});

function canvasInput() {
  const data = compactInput();
  data.identity.run_id = 'canvas-test';
  const bilingual = value => ({ en: value, 'zh-CN': value });
  data.readingEditor.schema_version = 'reading-editor-1.4';
  delete data.readingEditor.map;
  data.readingEditor.primary_finding_ids = ['burden'];
  data.readingEditor.argument = {
    question: { text: bilingual('How was burden measured?'), section_id: 'methods' },
    branches: [{ id: 'analysis', name: bilingual('Burden analysis') }],
    claims: ['design', 'measurement', 'result', 'scope'].map((id, index) => ({ id,
      title: bilingual(['The design defines the comparison.', 'Rates account for age.', 'Counts and rates differ.', 'The measures have different uses.'][index]),
      evidence: bilingual('Accepted study account.'), limit: bilingual(''),
      finding_ids: index === 2 ? ['burden'] : [], branch_id: 'analysis', section_id: 'findings' })),
    relations: ['question', 'design', 'measurement', 'result', 'scope'].map((from, index) => ({ from,
      to: ['design', 'measurement', 'result', 'scope', 'conclusion'][index], label: '结果整合' })),
    conclusion: { text: bilingual('Interpret each measure within its scope.'), section_id: 'findings' },
  };
  return data;
}

function methodsFirstInput(multiple, expanded = false) {
  const data = canvasInput();
  data.instructionProfile = 'configured-reading-2.3';
  data.readingEditor.schema_version = 'reading-editor-1.5';
  data.presentation.map.step_links = [];
  if (expanded) data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  for (const view of data.views) {
    const methods = view.sections.find(section => section.id === 'methods');
    const en = view.language === 'en';
    methods.heading = en ? 'Select the threshold' : '选择阈值';
    methods.paragraphs.push(en ? 'The threshold was averaged across the validation folds.' : '研究者对各验证折选出的阈值取平均。');
    if (multiple) view.sections.splice(view.sections.indexOf(methods) + 1, 0, {
      id: 'external-test', module_id: 'methods', heading: en ? 'Test the fixed threshold' : '检验固定阈值',
      paragraphs: [en ? 'The external cohort received the fixed threshold.' : '研究者把固定阈值用于外部队列。'],
    });
    data.readingEditor.languages[view.language].methods = [{
      id: 'threshold', title: en ? 'Fold-wise threshold' : '逐折定阈值',
      ...(expanded ? { explanation: en ? 'A threshold turns a score into a decision.' : '阈值把评分转为判断。', knowledge_ids: ['rate'] } : {}),
      application: en ? 'Defines a fixed decision rule.' : '确定固定的判定规则。',
      section_ids: expanded ? ['design', 'methods', 'findings'] : multiple ? ['methods', 'external-test'] : ['methods'],
    }];
    if (multiple) data.readingEditor.languages[view.language].methods.push({
      id: 'external-test', title: en ? 'External evaluation' : '外部评估',
      ...(expanded ? { explanation: en ? 'Independent evaluation uses separate observations.' : '独立评估采用另一批观察。' } : {}),
      application: en ? 'Tests the rule on an independent cohort.' : '在独立队列中检验规则。',
      section_ids: expanded ? ['external-test', 'findings'] : ['external-test'],
    });
  }
  data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
  return data;
}

for (const multiple of [false, true]) test(`historical 1.5 links a short index after ${multiple ? 'multiple method sections' : 'one method section'}`, () => {
  const result = renderReadingFirstObsidian(methodsFirstInput(multiple));
  assert.equal(result.generated_assets.length, 2);
  for (const note of result.notes) {
    const en = note.language === 'en';
    const heading = en ? '3. Research process and methods' : '3. 研究过程与方法';
    const first = en ? '3.1 Select the threshold' : '3.1 选择阈值';
    const index = (multiple ? '3.3 ' : '3.2 ') + (en ? 'Method index' : '方法索引');
    assert.ok(note.content.includes('## ' + heading + '\n'));
    assert.ok(note.content.includes('### ' + first + '\n'));
    const indexStart = note.content.indexOf('### ' + index + '\n');
    assert.ok(indexStart > note.content.indexOf('### ' + first + '\n'));
    if (multiple) assert.ok(indexStart > note.content.indexOf(en ? '### 3.2 Test the fixed threshold\n' : '### 3.2 检验固定阈值\n'));
    assert.ok(note.content.includes(`[${index}](#${encodeURIComponent(index)})`));
    assert.ok(note.content.slice(indexStart).includes(`(#${encodeURIComponent(first)})`));
    assert.doesNotMatch(note.content, /\[!\w+\]-|Methods and concepts at a glance|方法与概念索引/);
  }
  const files = [...result.notes, ...result.supportNotes,
    ...result.generated_assets.map(row => ({ path: row.path, bytes: Buffer.from(row.content) })),
    ...result.assetPaths.filter(path => !path.endsWith('.canvas')).map(path => ({ path, bytes: Buffer.from('resource') }))];
  assert.equal(validateReadingFirstPreviewFiles(files).status, 'passed');
});

test('2.4 uses the scoped one-to-one claim title for both staged findings and study links', () => {
  const data = methodsFirstInput(false, true);
  data.instructionProfile = 'configured-reading-2.4';
  data.stagedResearchMap = true;
  const { argument } = data.readingEditor;
  const text = en => ({ en, 'zh-CN': '已核对的发现' });
  argument.claims[2].title = text('Corrected finding');
  argument.stage_map = {
    stages: [{ id:'main', title:text('Main'), entry:text('Study'), step_ids:['estimate'], claim_ids:argument.claims.map(c=>c.id) }],
    transitions: [], step_text:{estimate:text('Analysis')}, finding_text:{burden:text('Observed estimates')},
  };
  const issue = { severity:'material', repair_owner:'renderer', repair_scope:{status:'located', section_ids:['findings'], editor_fields:['map']} };
  const original = structuredClone(data);
  const before = renderReadingFirstObsidian(data);
  const repair = () => repairFindingLabels(data.presentation, data.readingEditor, [issue]);
  const after = renderReadingFirstObsidian({...data, presentation:repair()});
  for (const {language, content} of after.notes) {
    const title = argument.claims[2].title[language];
    assert.ok(content.includes('['+title+']('));
    assert.ok(after.generated_assets.find(a=>a.language===language).content.includes('**'+title+'**'));
    assert.ok(!before.notes.find(n=>n.language===language).content.includes('['+title+']('));
  }
  assert.deepEqual(data, original);
  issue.repair_scope.section_ids = ['methods'];
  assert.deepEqual(repair(), data.presentation);
  issue.repair_scope.section_ids = ['findings'];
  argument.claims[2].finding_ids.push('other');
  assert.deepEqual(repair(), data.presentation);
});

test('2.4 renders method steps grouped under design only with matching bilingual index and map evidence', () => {
  const data = methodsFirstInput(false, true);
  data.instructionProfile = 'configured-reading-2.4';
  data.readingEditor.argument.question.section_id = 'design';
  data.presentation.map.steps[0].section_id = 'methods';
  const expected = renderReadingFirstObsidian(data);
  for (const view of data.views) view.sections.find(row => row.id === 'methods').module_id = 'design';
  data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
  const before = structuredClone(data);
  const output = renderReadingFirstObsidian(data);
  assert.deepEqual(output.notes, expected.notes);
  assert.deepEqual(output.generated_assets, expected.generated_assets);
  assert.deepEqual(data, before);
  data.presentation.map.steps[0].section_id = 'design';
  assert.throws(() => renderReadingFirstObsidian(data), {code:'RF_OBSIDIAN_MODULE_INVALID'});
  data.presentation.map.steps[0].section_id = 'methods';
  for (const lang of Object.values(data.readingEditor.languages)) lang.methods[0].section_ids = ['design','findings'];
  assert.throws(() => renderReadingFirstObsidian(data), {code:'RF_OBSIDIAN_MODULE_INVALID'});
});

test('1.5 opens Chapter 3 with expanded bilingual entries and links to the renumbered sections', () => {
  const result = renderReadingFirstObsidian(methodsFirstInput(true, true));
  for (const note of result.notes) {
    const en = note.language === 'en';
    const index = en ? '3.1 Methods and concepts at a glance' : '3.1 方法与概念索引';
    const first = en ? '3.2 Select the threshold' : '3.2 选择阈值';
    const next = en ? '3.3 Test the fixed threshold' : '3.3 检验固定阈值';
    const start = note.content.indexOf('### ' + index + '\n');
    const end = note.content.indexOf('### ' + first + '\n');
    assert.ok(start >= 0 && end > start);
    assert.ok(note.content.indexOf('### ' + next + '\n') > end);
    assert.ok(note.content.indexOf(`[${index}](#${encodeURIComponent(index)})`) < note.content.indexOf(`[${first}](#${encodeURIComponent(first)})`));
    const inventory = note.content.slice(start, end);
    assert.match(inventory, en ? /> \[!info\] 1\. Fold-wise threshold/ : /> \[!info\] 1\. 逐折定阈值/);
    assert.match(inventory, en ? /> \*\*Principle\*\*: A threshold turns a score into a decision\./ : /> \*\*原理\*\*：阈值把评分转为判断。/);
    assert.match(inventory, en ? /> \*\*Use in this study\*\*: Defines a fixed decision rule\./ : /> \*\*本文中的作用\*\*：确定固定的判定规则。/);
    assert.match(inventory, en ? /> \[!info\] 2\. External evaluation/ : /> \[!info\] 2\. 外部评估/);
    assert.ok(inventory.includes(`(#${encodeURIComponent(first)})`));
    assert.ok(inventory.includes(`(#${encodeURIComponent(next)})`));
    assert.match(inventory, /\.md/);
    assert.doesNotMatch(inventory, /\[!info\]-/);
  }
  assert.equal(result.supportNotes.length, 1);
  assert.match(result.supportNotes[0].content, /\.en\.md#\^rf-design/);
  assert.match(result.supportNotes[0].content, /\.zh-CN\.md#\^rf-methods/);
  assert.match(result.supportNotes[0].content, /\.en\.md#\^rf-findings/);
  const files = [...result.notes, ...result.supportNotes,
    ...result.generated_assets.map(row => ({ path: row.path, bytes: Buffer.from(row.content) })),
    ...result.assetPaths.filter(path => !path.endsWith('.canvas')).map(path => ({ path, bytes: Buffer.from('resource') }))];
  assert.equal(validateReadingFirstPreviewFiles(files).status, 'passed');
});

test('methods-first Writer-only rendition keeps full method body and matching navigation', () => {
  const data = methodsFirstInput(true);
  delete data.readingEditor;
  data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  for (const view of data.views) view.knowledge_content = [{
    id: 'rate', paragraphs: [view.language === 'en' ? 'A rate relates outcomes to a denominator.' : '率关联结局数和分母。'],
    application_section_ids: ['methods'],
  }];
  const { notes, supportNotes } = renderReadingFirstObsidian(data);
  for (const note of notes) {
    const en = note.language === 'en';
    assert.match(note.content, /^### 3\.1 (Select the threshold|选择阈值)$/m);
    assert.match(note.content, /^### 3\.2 (Test the fixed threshold|检验固定阈值)$/m);
    assert.match(note.content, en ? /averaged across the validation folds/ : /各验证折选出的阈值取平均/);
    assert.doesNotMatch(note.content, /Method index|方法索引/);
  }
  assert.match(supportNotes[0].content, /\.en\.md#\^rf-methods/);
  assert.match(supportNotes[0].content, /\.zh-CN\.md#\^rf-methods/);
  for (const view of data.views) delete view.knowledge_content[0].application_section_ids;
  const historical = renderReadingFirstObsidian(data);
  assert.doesNotMatch(historical.supportNotes[0].content, /#\^rf-methods/);
});

test('editor 1.4 renders bilingual Canvas assets and a numbered embedded research-map section', () => {
  const result = renderReadingFirstObsidian(canvasInput());
  assert.equal(result.generated_assets.length, 2);
  for (const asset of result.generated_assets) {
    assert.equal(asset.path, `Figures/canvas-test/research-map.${asset.language}.canvas`);
    assert.equal(asset.sha256, 'sha256:' + createHash('sha256').update(asset.content).digest('hex'));
    assert.equal(asset.byte_length, Buffer.byteLength(asset.content));
    assert.ok(result.assetPaths.includes(asset.path));
    const note = result.notes.find(row => row.language === asset.language);
    assert.ok(note.content.includes(`![[${asset.path}|${asset.language === 'en' ? 'Research map' : '研究导图'}|640]]`));
    assert.match(note.content, /### 2\.1 (Research map|研究导图)/);
    assert.doesNotMatch(note.content, /```mermaid|未画入导图的发现|Findings not shown in the map/);
    const noteTarget = note.path.replace(/\.md$/, '');
    assert.ok(JSON.parse(asset.content).nodes.some(node => node.text?.includes(`[[${noteTarget}#`)));
  }
  const files = [...result.notes, ...result.supportNotes,
    ...result.generated_assets.map(row => ({ path: row.path, bytes: Buffer.from(row.content) })),
    ...result.assetPaths.filter(path => !path.endsWith('.canvas')).map(path => ({ path, bytes: Buffer.from('resource') }))];
  assert.equal(validateReadingFirstPreviewFiles(files).status, 'passed');
  const asset = files.find(row => row.path.endsWith('.canvas'));
  const canvas = JSON.parse(asset.bytes);
  canvas.nodes.find(node => node.type === 'text' && node.text?.includes('[[')).text = '[[Missing note#Missing|Broken link]]';
  asset.bytes = Buffer.from(JSON.stringify(canvas));
  assert.throws(() => validateReadingFirstPreviewFiles(files), { code: 'RF_PREVIEW_LINK_UNRESOLVED' });
});

test('Canvas preview checks links with percent, brackets and inline heading formatting', () => {
  const data = canvasInput();
  for (const view of data.views) view.sections.find(section => section.id === 'findings').heading = 'Effect at 95% in [Arm A] and *Gene_A*';
  data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
  const result = renderReadingFirstObsidian(data);
  const files = [...result.notes, ...result.supportNotes,
    ...result.generated_assets.map(row => ({ path: row.path, bytes: Buffer.from(row.content) })),
    ...result.assetPaths.filter(path => !path.endsWith('.canvas')).map(path => ({ path, bytes: Buffer.from('resource') }))];
  const validation = validateReadingFirstPreviewFiles(files);
  assert.equal(validation.status, 'passed');
  assert.ok(validation.local_links > 10);
  const asset = files.find(row => row.path.endsWith('.canvas'));
  const canvas = JSON.parse(asset.bytes);
  const node = canvas.nodes.find(row => row.text?.includes('%25'));
  assert.ok(node);
  node.text = node.text.replace('%25', '%25missing');
  asset.bytes = Buffer.from(JSON.stringify(canvas));
  assert.throws(() => validateReadingFirstPreviewFiles(files), { code: 'RF_PREVIEW_ANCHOR_UNRESOLVED' });
});

test('editor 1.4 still renders both argument canvases when the registered map has no nodes', () => {
  const data = canvasInput();
  data.presentation.map = { steps: [], findings: [], relations: [] };
  data.readingEditor.primary_finding_ids = [];
  data.readingEditor.argument.claims.forEach(claim => { claim.finding_ids = []; });
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.generated_assets.length, 2);
  for (const note of result.notes) {
    assert.match(note.content, /### 2\.1 (Research map|研究导图)/);
    assert.match(note.content, /### 2\.2 /);
  }
});

function input() {
  return { identity: { paper_id: 'pap_' + 'a'.repeat(32) }, views: ['en', 'zh-CN'].map(language => ({ language, sections: [{ heading: 'Methods', paragraphs: ['Original abstract and methods.'] }, { heading: 'Results', paragraphs: ['The result.'] }] })), presentation: {
    schema_version: 'reading-first-obsidian-1.0', bibliography: { title: 'A study', first_author: 'Smith', year: 2024 }, source_pdf: 'Raw/paper.pdf', sections: [{ id: 'methods', indices: { en: 0, 'zh-CN': 0 } }, { id: 'results', indices: { en: 1, 'zh-CN': 1 } }],
    visuals: [{ id: 'fig-1', kind: 'figure', label: { en: 'Figure 1', 'zh-CN': '图1' }, caption: { en: 'Full caption.', 'zh-CN': '完整图注。' }, path: 'Figures/paper/fig1.png', page: 2, section_id: 'results', after_paragraph: 0 }],
    knowledge: [{ id: 'rate', kind: 'method', canonical_key: 'age-standardisation', title: { en: 'Age standardisation', 'zh-CN': '年龄标化' }, aliases: ['ASR'], paragraphs: { en: ['Background explanation.'], 'zh-CN': ['背景解释。'] }, placements: [{ section_id: 'methods', after_paragraph: 0 }], source_kind: 'method-background' }],
    map: { steps: [{ id: 'estimate', label: { en: 'Estimate', 'zh-CN': '估计' }, section_id: 'methods' }], findings: [{ id: 'burden', label: { en: 'Burden', 'zh-CN': '负担' }, section_id: 'results' }], relations: [{ step_id: 'estimate', finding_id: 'burden' }] },
  } };
}

test('shared bilingual knowledge uses one readable file with common formulas, sources and application links', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  Object.assign(data.presentation.knowledge[0], { sections: { en: [{ heading: 'Limits', paragraphs: ['Not a count.'] }], 'zh-CN': [{ heading: '局限', paragraphs: ['不是人数。'] }] }, formulas: [{ id: 'weighted', latex: 'r = \\sum w_i r_i', description: { en: 'Weighted rate', 'zh-CN': '加权率' } }], sources: [{ id: 'who', title: 'WHO', url: 'https://www.who.int/' }] });
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 1);
  assert.equal(result.supportNotes[0].path, 'Wiki/methods/年龄标化.md');
  assert.match(result.supportNotes[0].content, /## 中文[\s\S]*## English/);
  assert.match(result.supportNotes[0].content, /\\sum w_i r_i/);
  assert.match(result.supportNotes[0].content, /https:\/\/www.who.int\//);
  assert.match(result.notes[0].content, /\.md#English/);
  assert.match(result.notes[1].content, /\.md#%E4%B8%AD%E6%96%87/);
  assert.equal((result.supportNotes[0].content.match(/\\sum/g) ?? []).length, 1);
  const sharedNav = [...result.supportNotes[0].content.matchAll(/\]\(#([^)]*)\)/g)].map(match => decodeURI(match[1]));
  assert.ok(sharedNav.includes('公式 / Formulas'));
  assert.ok(sharedNav.includes('来源 / Sources'));
});

test('shared knowledge cross-references resolve forward and backward to the matching language', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const other = structuredClone(data.presentation.knowledge[0]);
  Object.assign(other, { id: 'other', canonical_key: 'other', aliases: [], title: { en: 'Other rate', 'zh-CN': '另一种率' } });
  data.presentation.knowledge.push(other);
  data.presentation.knowledge[0].paragraphs.en = ['See [other](apa-knowledge:other).'];
  other.sections = { 'zh-CN': [{ heading: '比较', paragraphs: ['参阅[标化](apa-knowledge:rate)。'] }] };
  const original = '# Existing\nHuman text.\n';
  data.knowledgeRegistry = [{ canonical_key: 'age-standardisation', aliases: ['ASR'], path: 'Wiki/methods/asr.md', content: original }];
  const result = renderReadingFirstObsidian(data);
  assert.ok(result.supportNotes[0].content.startsWith(original));
  assert.match(decodeURIComponent(result.supportNotes[0].content), /\[other\]\(另一种率\.md#English\)/);
  assert.match(decodeURIComponent(result.supportNotes[1].content), /\[标化\]\(asr\.md#中文\)/);
  for (const note of result.supportNotes) assert.doesNotMatch(note.content, /\]\(apa-knowledge:/);
  other.sections['zh-CN'][0].paragraphs = ['[unknown](apa-knowledge:missing)'];
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_REFERENCE_INVALID' });
});

for (const kind of ['measure', 'measurement']) test(`shared ${kind} background renders as a bilingual concept with its measure identity`, () => {
  const data = input();
  data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  Object.assign(data.presentation.knowledge[0], { kind, canonical_key: 'measure:standardised-rate' });
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 1);
  assert.equal(result.supportNotes[0].path, 'Wiki/concepts/年龄标化.md');
  assert.match(result.supportNotes[0].content, /type: concept\n/);
  assert.match(result.supportNotes[0].content, /canonical_key: measure:standardised-rate\n/);
  for (const note of result.notes) assert.match(note.content, /\.\.\/concepts\//);
  assert.equal(data.presentation.knowledge[0].kind, kind);
});

test('the method inventory links a paper-specific entry to its section in both notes', () => {
  const data = canvasInput();
  data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.presentation.knowledge[0].source_kind = 'paper-fact';
  delete data.presentation.visuals[0].chart_types;
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 0);
  for (const note of result.notes) {
    const label = note.language === 'en' ? 'Age standardisation' : '年龄标化';
    assert.ok(note.content.includes(`[${label}](#3.2%20methods%20details)`));
  }
});

test('rebase preserves a separate new support page while remapping its cross-reference', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const rate = data.presentation.knowledge[0], other = structuredClone(rate);
  Object.assign(other, { id: 'other', canonical_key: 'other', aliases: [], title: { en: 'Other rate', 'zh-CN': '另一种率' } });
  other.paragraphs.en = ['See [rate](apa-knowledge:rate).'];
  data.presentation.knowledge.push(other);
  const render = rendering => {
    const result = renderReadingFirstObsidian({ ...data, ...rendering });
    const omitBytes = ({ bytes, ...note }) => note;
    return { ...result, notes: result.notes.map(omitBytes), supportNotes: result.supportNotes.map(omitBytes) };
  };
  const originalRendering = { knowledgeRegistry: [] }, candidate = { ...render(originalRendering), presentation_fingerprint: 'original-presentation' };
  const registered = structuredClone(data); registered.presentation.knowledge.pop();
  registered.presentation.knowledge[0].title['zh-CN'] = '已登记年龄标化';
  registered.identity.paper_id = 'pap_' + 'b'.repeat(32);
  const existing = renderReadingFirstObsidian(registered).supportNotes[0];
  const rendering = { knowledgeRegistry: [{ id: rate.id, canonical_key: rate.canonical_key, path: existing.path, content: existing.content,
    content_sha256: 'sha256:' + createHash('sha256').update(existing.content).digest('hex'), current_content: true }] };
  const { record } = computeKnowledgeRebase({ recipe: { recipe_fingerprint: 'original-recipe', rendering: originalRendering, candidate }, rendering, render, presentation: data.presentation,
    identity: data.identity, readingReviewFingerprint: 'review', generationId: 'registered-generation' });
  const next = record.candidate.supportNotes.find(note => note.id === other.id);
  const original = candidate.supportNotes.find(note => note.id === other.id);
  assert.equal(next.path, original.path);
  assert.equal(next.content, original.content.replace(encodeURIComponent(rate.title['zh-CN']), encodeURIComponent('已登记年龄标化')));
  assert.ok(record.nodes.some(node => node.path === next.path && node.mode_after === 'created'));
});

test('shared retained state resolves a non-selected committed node only by unique stable ID', () => {
  const previous = input();
  previous.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const other = structuredClone(previous.presentation.knowledge[0]);
  Object.assign(other, { id: 'other', canonical_key: 'other', aliases: [], title: { en: 'Other method', 'zh-CN': '另一种方法' } });
  previous.presentation.knowledge.push(other);
  previous.presentation.knowledge[0].paragraphs = { en: ['Prior [method](apa-knowledge:other).'], 'zh-CN': ['既有[方法](apa-knowledge:other)。'] };
  const prior = renderReadingFirstObsidian(previous).supportNotes;
  const current = input();
  current.presentation.knowledge_layout = 'shared-bilingual-1.0';
  current.knowledgeRegistry = [
    { id: 'rate', canonical_key: 'age-standardisation', path: prior[0].path, content: prior[0].content },
    { id: 'other', canonical_key: 'other', path: prior[1].path, content: prior[1].content },
  ];
  const result = renderReadingFirstObsidian(current);
  assert.equal(result.supportNotes.length, 1);
  const body = decodeURIComponent(result.supportNotes[0].content);
  assert.match(body, /Prior \[method\]\(另一种方法\.md#English\)/);
  assert.match(body, /既有\[方法\]\(另一种方法\.md#中文\)/);
  assert.doesNotMatch(body, /\]\(apa-knowledge:/);
  current.knowledgeRegistry.pop();
  assert.throws(() => renderReadingFirstObsidian(current), { code: 'RF_OBSIDIAN_REFERENCE_INVALID' });
  current.knowledgeRegistry.push({ id: 'not-other', aliases: ['other'], path: prior[1].path, content: prior[1].content });
  assert.throws(() => renderReadingFirstObsidian(current), { code: 'RF_OBSIDIAN_REFERENCE_INVALID' });
  current.knowledgeRegistry.pop();
  current.knowledgeRegistry.push({ id: 'other', path: prior[1].path, content: prior[1].content }, { id: 'other', path: 'Wiki/methods/ambiguous.md', content: prior[1].content });
  assert.throws(() => renderReadingFirstObsidian(current), { code: 'RF_OBSIDIAN_REFERENCE_INVALID' });
});

test('shared bilingual confirmed identity reuse exports a merged candidate preserving original human bytes', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const original = '---\ncustom: keep\n---\n# Existing\nHuman text.\n';
  data.knowledgeRegistry = [{ canonical_key: 'age-standardisation', aliases: ['ASR'], path: 'Wiki/methods/asr.md', content: original }];
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 1); assert.equal(result.knowledgeProposals.length, 1);
  assert.ok(result.supportNotes[0].content.startsWith(original));
  assert.equal(result.supportNotes[0].path, 'Wiki/methods/asr.md');
});

test('shared bilingual later papers enrich one managed explanation without duplicating headings or losing applications', () => {
  const first = input(); first.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const old = renderReadingFirstObsidian(first).supportNotes[0];
  const second = input(); second.presentation.knowledge_layout = 'shared-bilingual-1.0'; second.identity.paper_id = 'pap_' + 'b'.repeat(32);
  second.presentation.bibliography.title = 'Another study';
  second.presentation.knowledge[0].paragraphs.en.push('A new interpretation limit.');
  second.knowledgeRegistry = [{ canonical_key: 'age-standardisation', path: old.path, content: old.content + '\nMy own annotation.\n' }];
  const result = renderReadingFirstObsidian(second).supportNotes[0].content;
  assert.equal((result.match(/^## English$/gm) ?? []).length, 1);
  assert.equal((result.match(/Background explanation\./g) ?? []).length, 1);
  assert.match(result, /A new interpretation limit\./); assert.match(result, /My own annotation\./);
  assert.match(result, /another-study/i); assert.match(result, /a-study/i);
  assert.match(result, /\[A study · 中文\]/); assert.match(result, /\[Another study · English\]/);
});

test('shared bilingual later paper adds to a committed node without dropping its sections or sources', () => {
  const first = input(); first.presentation.knowledge_layout = 'shared-bilingual-1.0';
  Object.assign(first.presentation.knowledge[0], {
    sections: { en: [{ heading: 'Example', paragraphs: ['Synthetic committed example.'] }], 'zh-CN': [{ heading: '算例', paragraphs: ['已提交的合成算例。'] }] },
    sources: [{ id: 'cdc', title: 'CDC committed source', url: 'https://example.org/cdc' }] });
  const old = renderReadingFirstObsidian(first).supportNotes[0];
  const later = () => {
    const second = input(); second.presentation.knowledge_layout = 'shared-bilingual-1.0'; second.identity.paper_id = 'pap_' + 'c'.repeat(32);
    second.presentation.bibliography.title = 'Later study';
    Object.assign(second.presentation.knowledge[0], { paragraphs: { en: ['Later paper-specific reading lesson.'], 'zh-CN': ['后续论文的读表经验。'] },
      sources: [{ title: 'Later study', url: 'https://doi.org/10.1/later' }] });
    return second;
  };
  const second = later(); second.knowledgeRegistry = [{ canonical_key: 'age-standardisation', path: old.path, content: old.content }];
  const merged = renderReadingFirstObsidian(second).supportNotes[0].content;
  for (const kept of ['Background explanation.', 'Synthetic committed example.', '已提交的合成算例。', 'https://example.org/cdc']) assert.ok(merged.includes(kept), kept);
  assert.match(merged, /### Addition from Later study\n\nLater paper-specific reading lesson\./);
  assert.match(merged, /### 论文增补：Later study\n\n后续论文的读表经验。/);
  assert.match(merged, /https:\/\/doi\.org\/10\.1\/later/);
  const again = later(); again.knowledgeRegistry = [{ canonical_key: 'age-standardisation', path: old.path, content: merged }];
  const rerendered = renderReadingFirstObsidian(again).supportNotes[0].content;
  assert.equal((rerendered.match(/Later paper-specific reading lesson\./g) ?? []).length, 1);
  assert.equal((rerendered.match(/Synthetic committed example\./g) ?? []).length, 1);
});

test('shared bilingual Writer knowledge overlay stays isolated to its language and leaves scientific catalog immutable', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const frozen = structuredClone(data.presentation);
  data.views[0].knowledge_content = [{ id: 'rate', paragraphs: ['Writer English.'], sections: [{ heading: 'Limits', paragraphs: ['English limitation.'] }] }];
  const result = applyReadingFirstKnowledgeContent(data);
  assert.deepEqual(data.presentation, frozen);
  assert.deepEqual(result.knowledge[0].paragraphs.en, ['Writer English.']);
  assert.deepEqual(result.knowledge[0].paragraphs['zh-CN'], frozen.knowledge[0].paragraphs['zh-CN']);
  data.views[0].knowledge_content[0].id = 'unknown';
  assert.throws(() => applyReadingFirstKnowledgeContent(data), { code: 'RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID' });
});

test('shared bilingual identity drafts ambiguous language paths and rejects duplicate candidate filenames', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.knowledgeRegistry = ['en', 'zh-CN'].map(language => ({ canonical_key: 'age-standardisation', aliases: ['ASR'], language, path: `Wiki/methods/asr.${language}.md`, content: '# Old\n' }));
  const ambiguous = renderReadingFirstObsidian(data);
  assert.equal(ambiguous.knowledgeProposals.length, 0);
  assert.deepEqual(ambiguous.knowledgeMergeCandidates.map(row => row.registered_path), data.knowledgeRegistry.map(row => row.path));
  data.knowledgeRegistry = [];
  data.presentation.knowledge.push({ ...structuredClone(data.presentation.knowledge[0]), id: 'other', canonical_key: 'other', aliases: [] });
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_TARGET_COLLISION' });
});

test('shared bilingual chart labels link to generic knowledge and formula images retain source links', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.presentation.visuals[0].kind = 'formula';
  data.presentation.visuals[0].chart_types = [{ knowledge_id: 'rate', label: { en: 'Weighted chart', 'zh-CN': '加权图' }, panel: 'A' }];
  const result = renderReadingFirstObsidian(data);
  assert.match(result.notes[0].content, /A.*Weighted chart.*\.md#English/);
  assert.match(result.notes[1].content, /加权图.*\.md#%E4%B8%AD%E6%96%87/);
});
test('identical and mixed chart-type sets both retain their named panels', () => {
  const data = input(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const second = { ...structuredClone(data.presentation.knowledge[0]), id: 'other', canonical_key: 'other', aliases: [], title: { en: 'Other', 'zh-CN': '其他' } };
  data.presentation.knowledge.push(second);
  data.presentation.visuals[0].chart_types = ['Group A', 'Group B'].flatMap(panel => [
    { knowledge_id: 'rate', label: { en: 'Pie', 'zh-CN': '饼图' }, panel },
    { knowledge_id: 'other', label: { en: 'Bar', 'zh-CN': '条形图' }, panel },
  ]);
  const result = renderReadingFirstObsidian(data);
  const en = result.notes[0].content.split('\n').find(line => line.startsWith('**Chart type**'));
  const zh = result.notes[1].content.split('\n').find(line => line.startsWith('**图型**'));
  assert.match(en, /Group A: \[Pie\].*Group A: \[Bar\].*Group B: \[Pie\].*Group B: \[Bar\]/);
  assert.match(zh, /Group A: \[饼图\].*Group A: \[条形图\].*Group B: \[饼图\].*Group B: \[条形图\]/);
  data.presentation.visuals[0].chart_types.pop();
  assert.match(renderReadingFirstObsidian(data).notes[0].content, /Group A:.*Group B:/);
});

test('renders complete bilingual relative-linked reading pages and knowledge candidates', () => {
  const rendered = renderReadingFirstObsidian(input());
  assert.equal(rendered.notes.length, 2);
  assert.equal(rendered.supportNotes.length, 2);
  const note = rendered.notes[0].content;
  assert.match(note, /Original abstract and methods\./);
  assert.ok(note.indexOf('```mermaid') < note.indexOf('## Methods'));
  assert.match(note, /!\[Figure 1\]\(\.\.\/\.\.\/Figures\/paper\/fig1.png\)/);
  assert.match(note, /paper.pdf#page=2/);
  assert.match(note, /#\^rf-methods/);
  assert.match(note, /#\^rf-results/);
  assert.match(note, /Method background/);
  assert.doesNotMatch(note, /[A-Z]:\\/);
  assert.equal(rendered.review.status, 'pending');
});
test('updates managed body while preserving personal prose, free body and custom YAML', () => {
  const first = renderReadingFirstObsidian(input());
  const old = first.notes[0];
  const bytes = Buffer.from(old.content.replace('---\n<!--', 'custom: keep\n---\nFree preface.\n<!--').replace('## Personal Notes\n', '## Personal Notes\nMy annotation.\n'));
  const next = input(); next.targetRegistry = first.targetRegistry; next.existingTargets = [{ path: old.path, bytes, managedHash: old.managedHash }]; next.views[0].sections[1].paragraphs = ['New result.'];
  const updated = renderReadingFirstObsidian(next).notes[0].content;
  assert.match(updated, /custom: keep/); assert.match(updated, /Free preface\./); assert.match(updated, /My annotation\./); assert.match(updated, /New result\./);
});
test('matches confirmed canonical identity with aliases; proposes additions without overwriting existing nodes', () => {
  const data = input(); data.knowledgeRegistry = [{ id: 'existing', canonical_key: 'age-standardisation', aliases: ['ASR'], path: 'Wiki/methods/existing.en.md', language: 'en' }];
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 1);
  assert.equal(result.knowledgeProposals.length, 1);
  assert.match(result.notes[0].content, /existing.en.md/);
});
test('new Writer section IDs resolve independently of language order and placements default to end', () => {
  const data = input();
  data.presentation.sections.forEach(section => { delete section.indices; });
  data.views.forEach(view => { view.sections[0].id = 'methods'; view.sections[1].id = 'results'; });
  data.views[1].sections.reverse();
  delete data.presentation.visuals[0].after_paragraph;
  delete data.presentation.knowledge[0].placements[0].after_paragraph;
  const result = renderReadingFirstObsidian(data);
  assert.match(result.notes[1].content, /The result\.[\s\S]*!\[图1\]/);
  assert.ok(result.notes[1].content.indexOf('## Results') < result.notes[1].content.indexOf('## Methods'));
});
test('scientific titles retain punctuation in display while registry paths are safe', () => {
  const data = input(); data.presentation.bibliography.title = { en: 'Cancer: rates / populations', 'zh-CN': '癌症：率与人群' };
  const result = renderReadingFirstObsidian(data);
  assert.match(result.notes[0].content, /# Cancer: rates \/ populations/);
  assert.match(result.notes[1].content, /# 癌症：率与人群/);
  assert.doesNotMatch(result.notes[0].path, /:/);
});
test('an existing unilingual shared node serves both languages without duplicate creation', () => {
  const data = input(); data.knowledgeRegistry = [{ canonical_key: 'age-standardisation', path: 'Wiki/methods/asir.md' }];
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 0);
  assert.equal(result.knowledgeProposals.length, 2);
  result.notes.forEach(note => assert.match(note.content, /asir.md/));
});
test('existing registered paper targets remain stable after display title changes', () => {
  const data = input(); const first = renderReadingFirstObsidian(data);
  data.targetRegistry = first.targetRegistry; data.presentation.bibliography.title = 'Revised title';
  const next = renderReadingFirstObsidian(data);
  assert.equal(next.notes[0].path, first.notes[0].path);
  assert.match(next.notes[0].content, /# Revised title/);
});
test('map follows original abstract and stable anchors attach to real prose', () => {
  const data = input();
  data.views.forEach(view => view.sections.unshift({ id: 'abstract', heading: 'Abstract', paragraphs: ['Verbatim abstract.'] }));
  data.presentation.sections.unshift({ id: 'abstract', indices: { en: 0, 'zh-CN': 0 } });
  data.presentation.sections[1].indices = { en: 1, 'zh-CN': 1 }; data.presentation.sections[2].indices = { en: 2, 'zh-CN': 2 };
  const note = renderReadingFirstObsidian(data).notes[0].content;
  assert.ok(note.indexOf('Verbatim abstract.') < note.indexOf('```mermaid'));
  assert.match(note, /Original abstract and methods\. \^rf-methods/);
  assert.doesNotMatch(note, /\n\n\^rf-methods/);
});
test('study facts stay in the paper section and do not create shared candidates or proposals', () => {
  const data = input();
  data.presentation.knowledge[0].source_kind = 'paper-fact';
  data.presentation.knowledge[0].paragraphs = { en: ['Original abstract and methods.', 'A paper-specific setting.'], 'zh-CN': ['本文特定设置。'] };
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 0); assert.equal(result.knowledgeProposals.length, 0);
  assert.equal(result.notes[0].content.split('Original abstract and methods.').length - 1, 1);
  assert.match(result.notes[0].content, /A paper-specific setting\./);
  assert.match(result.notes[1].content, /本文特定设置。/);
});
test('requires both language display titles for localized bibliography', () => {
  const data = input(); data.presentation.bibliography.title = { en: 'A study' };
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_TEXT_REQUIRED' });
});
for (const [label, mutate, error] of [
  ['unsafe asset', x => { x.presentation.visuals[0].path = '../escape.png'; }, 'RF_OBSIDIAN_PATH_INVALID'],
  ['asset outside Figures', x => { x.presentation.visuals[0].path = 'Wiki/image.png'; }, 'RF_OBSIDIAN_PATH_INVALID'],
  ['PDF outside Raw', x => { x.presentation.source_pdf = 'Wiki/source.pdf'; }, 'RF_OBSIDIAN_PATH_INVALID'],
  ['invalid placement', x => { x.presentation.visuals[0].after_paragraph = 2; }, 'RF_OBSIDIAN_PLACEMENT_INVALID'],
  ['duplicate section', x => { x.presentation.sections[1].id = 'methods'; }, 'RF_OBSIDIAN_SECTION_INVALID'],
  ['ambiguous existing identity', x => { x.knowledgeRegistry = [{ aliases: ['ASR'], path: 'Wiki/methods/a.en.md', language: 'en' }, { aliases: ['ASR'], path: 'Wiki/methods/b.en.md', language: 'en' }]; }, 'RF_OBSIDIAN_KNOWLEDGE_AMBIGUOUS'],
]) test(`rejects ${label}`, () => { const value = input(); mutate(value); assert.throws(() => renderReadingFirstObsidian(value), { code: error }); });

function writerInput() {
  const data = input();
  const ids = ['abstract', 'design', 'methods', 'findings', 'discussion', 'limitations', 'conclusion'];
  data.presentation.layout = 'writer-modules-1.0';
  data.presentation.modules = ids.map(id => ({ id, label: { en: id.toUpperCase(), 'zh-CN': id } }));
  data.presentation.sources = [{ id: 'paper', path: data.presentation.source_pdf }];
  data.presentation.bibliography.doi = '10.1234/example';
  data.presentation.map.steps[0].section_id = 'design';
  data.presentation.map.findings[0].section_id = 'findings';
  data.views.forEach(view => {
    view.sections = ids.map(id => ({ id, module_id: id, heading: id + ' details', paragraphs: ['**Key point.**\n\n> [!note]\n> A useful qualification.'] }));
    view.sections[2].paragraphs.push('[Source](apa-source:paper#page=2), [figure](apa-visual:fig-1), [method](apa-knowledge:rate).');
    view.placements = { visuals: [{ id: 'fig-1', section_id: 'findings', after_paragraph: 0 }], knowledge: [{ id: 'rate', section_id: 'methods', after_paragraph: 1 }] };
  });
  return data;
}

test('visual page links use registered main and supplement sources in both languages', () => {
  const data = writerInput();
  data.presentation.sources.push({ id: 'supplement', path: 'Raw/supplement.pdf' });
  const main = data.presentation.visuals[0];
  const byId = { ...structuredClone(main), id: 'fig-2', page: 4, source_id: 'supplement' };
  const byPath = { ...structuredClone(main), id: 'fig-3', page: 5, source_path: 'Raw/supplement.pdf' };
  const byBoth = { ...structuredClone(main), id: 'fig-4', page: 6, source_id: 'supplement', source_path: 'Raw/supplement.pdf' };
  data.presentation.visuals.push(byId, byPath, byBoth);
  data.views.forEach(view => view.placements.visuals.push(...[byId, byPath, byBoth].map(visual => ({ id: visual.id, section_id: 'findings', after_paragraph: 0 }))));
  const result = renderReadingFirstObsidian(data);
  for (const note of result.notes) {
    assert.ok(note.content.includes('Raw/paper.pdf#page=2'));
    for (const page of [4, 5, 6]) assert.ok(note.content.includes('Raw/supplement.pdf#page=' + page));
  }
});

test('Writer layout links directly to registered supplementary files in both languages', () => {
  const data = writerInput();
  data.presentation.sources.push(
    { id: 'supplement-1', kind: 'supplementary', path: 'Clippings/Supplement (figures).pdf' },
    { id: 'appendix', kind: 'supplement', path: 'Clippings/Supplement (tables).docx' },
  );
  for (const view of data.views) {
    view.sections[3].paragraphs.push('[S22A](apa-source:supplement-1), [Tables](apa-source:appendix), [Figure S1](apa-source:supplement-1#page=4).');
  }
  for (const note of renderReadingFirstObsidian(data).notes) {
    assert.ok(note.content.includes('[S22A](../../Clippings/Supplement%20%28figures%29.pdf)'));
    assert.ok(note.content.includes('[Tables](../../Clippings/Supplement%20%28tables%29.docx)'));
    assert.ok(note.content.includes('[Figure S1](../../Clippings/Supplement%20%28figures%29.pdf#page=4)'));
    assert.ok(note.content.includes('[Source](../../Raw/paper.pdf#page=2)'));
  }
});

test('shared knowledge keeps registered PDF pages when another paper reuses the node', () => {
  const first = writerInput();
  first.presentation.knowledge_layout = 'shared-bilingual-1.0';
  const ref = (source_id, page) => ({ source_id, locator: { kind: 'pdf-page', page } });
  first.presentation.knowledge[0].sources = [
    { title: 'Existing web source', url: 'https://example.org/method' },
    ref('paper', 27),
  ];
  const old = renderReadingFirstObsidian(first).supportNotes[0];
  assert.match(old.content, /\]\(\.\.\/\.\.\/Raw\/paper\.pdf#page=27\)/);

  const second = writerInput();
  second.identity.paper_id = 'pap_' + 'b'.repeat(32);
  second.presentation.knowledge_layout = 'shared-bilingual-1.0';
  second.presentation.source_pdf = 'Clippings/Second paper (author version).pdf';
  second.presentation.sources[0].path = second.presentation.source_pdf;
  second.presentation.knowledge[0].sources = [ref('paper', 27), ref('paper', 28)];
  second.knowledgeRegistry = [{ canonical_key: 'age-standardisation', path: old.path, content: old.content, current_content: true }];
  const updated = renderReadingFirstObsidian(second).supportNotes[0].content;
  assert.match(updated, /\]\(https:\/\/example\.org\/method\)/);
  assert.match(updated, /\]\(\.\.\/\.\.\/Raw\/paper\.pdf#page=27\)/);
  for (const page of [27, 28]) {
    assert.ok(updated.includes('../../Clippings/Second%20paper%20%28author%20version%29.pdf#page=' + page));
  }

  const render = rendering => {
    const result = renderReadingFirstObsidian({ ...second, ...rendering });
    const omitBytes = ({ bytes, ...note }) => note;
    return { ...result, notes: result.notes.map(omitBytes), supportNotes: result.supportNotes.map(omitBytes) };
  };
  const originalRendering = { knowledgeRegistry: second.knowledgeRegistry };
  const candidate = { ...render(originalRendering), presentation_fingerprint: 'reviewed-render' };
  const current = old.content + '\nManual addition.\n';
  const rendering = { knowledgeRegistry: [{ ...second.knowledgeRegistry[0], content: current,
    content_sha256: 'sha256:' + createHash('sha256').update(current).digest('hex') }] };
  const { record } = computeKnowledgeRebase({ recipe: { recipe_fingerprint: 'original-recipe', rendering: originalRendering, candidate },
    rendering, render, presentation: second.presentation, identity: second.identity, readingReviewFingerprint: 'review', generationId: 'current' });
  assert.match(record.candidate.supportNotes[0].content, /Manual addition\./);
  assert.match(record.candidate.supportNotes[0].content, /Second%20paper%20%28author%20version%29\.pdf#page=28/);

  second.presentation.knowledge[0].sources = [ref('unknown', 27)];
  assert.throws(() => renderReadingFirstObsidian(second), { code: 'RF_OBSIDIAN_KNOWLEDGE_SOURCE_INVALID' });
});

test('DOCX visual links use figure locator without a page fragment', () => {
  const data = writerInput();
  data.presentation.sources.push({ id: 'supplement', path: 'Raw/supplement.docx', kind: 'supplement' });
  Object.assign(data.presentation.visuals[0], { source_id: 'supplement', locator: { kind: 'docx-figure', figure: 'S4', paragraph: 4 } });
  delete data.presentation.visuals[0].page;
  const result = renderReadingFirstObsidian(data);
  for (const note of result.notes) {
    assert.match(note.content, /Raw\/supplement\.docx\)/);
    assert.doesNotMatch(note.content, /supplement\.docx#page=/);
    assert.match(note.content, /S4/);
  }
});

test('PDF visual can use a physical-page locator', () => {
  const data = writerInput();
  data.presentation.visuals[0].locator = { kind: 'pdf-page', page: 3 };
  delete data.presentation.visuals[0].page;
  for (const note of renderReadingFirstObsidian(data).notes) assert.match(note.content, /Raw\/paper\.pdf#page=3/);
});

for (const [name, source] of [
  ['unknown source id', { source_id: 'missing' }],
  ['unregistered source path', { source_path: 'Raw/unregistered.pdf' }],
  ['conflicting source id and path', { source_id: 'paper', source_path: 'Raw/supplement.pdf' }],
]) test('visual page link rejects ' + name, () => {
  const data = writerInput();
  data.presentation.sources.push({ id: 'supplement', path: 'Raw/supplement.pdf' });
  Object.assign(data.presentation.visuals[0], source);
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_SOURCE_INVALID' });
});

test('visual provenance accepts the original scientific source id with an explicitly bound main PDF and no presentation source map', () => {
  const data = writerInput();
  delete data.presentation.sources;
  data.views.forEach(view => { view.sections[2].paragraphs[1] = 'Figure and method.'; });
  Object.assign(data.presentation.visuals[0], { source_id: 'scientific-source', source_path: 'Raw/paper.pdf', source_sha256: 'sha256:' + 'a'.repeat(64) });
  for (const note of renderReadingFirstObsidian(data).notes) assert.ok(note.content.includes('Raw/paper.pdf#page=2'));
  data.presentation.visuals[0].source_path = 'Raw/supplement.pdf';
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_SOURCE_INVALID' });
});

test('Writer modules produce hierarchy, full DOI and resolved references while preserving Markdown', () => {
  const result = renderReadingFirstObsidian(writerInput());
  const note = result.notes[0].content;
  assert.match(result.notes[0].path, /\/Smith-2024-A-study--/);
  assert.match(note, /DOI: \[10\.1234\/example\]/);
  assert.match(note, /## METHODS\n\n### methods details/);
  assert.match(note, /- \[METHODS\]\(#METHODS\)/);
  assert.match(note, /- \[Figures and tables\]\(#Figures%20and%20tables\)/);
  assert.match(note, /- \[Personal Notes\]\(#Personal%20Notes\)/);
  assert.match(note, /\[Open full-size image\]\(\.\.\/\.\.\/Figures\/paper\/fig1.png\)/);
  assert.match(result.notes[1].content, /\[查看大图\]\(\.\.\/\.\.\/Figures\/paper\/fig1.png\)/);
  assert.match(note, /> A useful qualification\.\n\n\^rf-methods/);
  assert.match(note, /  - \[methods details\]\(#\^rf-methods\)/);
  assert.match(note, /\*\*Key point\.\*\*\n\n> \[!note\]\n> A useful qualification\./);
  assert.match(note, /\[Source\]\(\.\.\/\.\.\/Raw\/paper.pdf#page=2\)/);
  assert.match(note, /\[figure\]\(#\^rf-visual-fig-1\)/);
  assert.doesNotMatch(note, /apa-(source|visual|knowledge):/);
  assert.ok(note.indexOf('```mermaid') < note.indexOf('### design details'));
  assert.ok(note.indexOf('## ABSTRACT') < note.indexOf('```mermaid'));
});

for (const [name, mutate, code] of [
  ['missing module', value => value.views.forEach(view => view.sections.pop()), 'RF_OBSIDIAN_MODULE_INVALID'],
  ['different bilingual structure', value => { value.views[1].sections[0].id = 'other'; }, 'RF_OBSIDIAN_BILINGUAL_STRUCTURE_INVALID'],
  ['unplaced figure', value => { value.views[0].placements.visuals = []; }, 'RF_OBSIDIAN_PLACEMENT_INVALID'],
  ['unplaced background', value => { value.views[0].placements.knowledge = []; }, 'RF_OBSIDIAN_PLACEMENT_INVALID'],
  ['unknown figure placement', value => { value.views[0].placements.visuals[0].id = 'missing'; }, 'RF_OBSIDIAN_PLACEMENT_INVALID'],
  ['bad language-specific offset', value => { value.views[1].placements.knowledge[0].after_paragraph = 2; }, 'RF_OBSIDIAN_PLACEMENT_INVALID'],
  ['unknown source', value => { value.views[0].sections[0].paragraphs = ['[page](apa-source:missing#page=2)']; }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['unregistered bare source', value => { value.views[0].sections[0].paragraphs = ['[source](apa-source:missing)']; }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['bare main source', value => { value.views[0].sections[0].paragraphs = ['[source](apa-source:paper)']; }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['bare source without a supplementary identity', value => {
    value.presentation.sources.push({ id: 'appendix', kind: 'authoritative_method', path: 'Raw/appendix.pdf' });
    value.views[0].sections[0].paragraphs = ['[source](apa-source:appendix)'];
  }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['unsupported supplementary fragment', value => {
    value.presentation.sources.push({ id: 'supplement-1', kind: 'supplementary', path: 'Raw/supplement.pdf' });
    value.views[0].sections[0].paragraphs = ['[source](apa-source:supplement-1#S22A)'];
  }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['invalid source page', value => { value.views[0].sections[0].paragraphs = ['[page](apa-source:paper#page=0)']; }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
  ['unknown inline figure', value => { value.views[0].sections[0].paragraphs = ['[figure](apa-visual:missing)']; }, 'RF_OBSIDIAN_REFERENCE_INVALID'],
]) test(`Writer layout rejects ${name}`, () => {
  const value = writerInput(); mutate(value);
  assert.throws(() => renderReadingFirstObsidian(value), { code });
});

function editedInput() {
  const data = writerInput();
  data.views.forEach(view => {
    view.sections[3].paragraphs = ['The total burden increased, while the standardised rate was lower.', 'Rates and counts answer different questions.'];
    view.placements.visuals[0].after_paragraph = 1;
  });
  data.readingEditor = { schema_version: 'reading-editor-1.3', views_fingerprint: readingFirstViewsFingerprint(data.views), map: { nodes: [{ id: 'estimate', stage: 'measurement' }] }, languages: Object.fromEntries(data.views.map(view => [view.language, {
    visuals: [],
    overview: [{ text: 'Counts and rates have different meanings.', section_ids: ['findings', 'methods'] }],
    sections: [{ section_id: 'findings', takeaway: 'The comparison depends on the measure.', emphasis: [{ paragraph_index: 0, text: 'total burden increased' }], subheadings: [{ before_paragraph: 1, heading: 'Population and rate' }] }],
    methods: [{ id: 'counts', title: 'Counts', explanation: 'Counts describe the total burden.', application: 'The study reports burden.', section_ids: ['findings'] }, { id: 'rate', title: 'Standardisation', explanation: 'Rates adjust age structure.', application: 'The study compares rates.', section_ids: ['methods', 'findings'], knowledge_id: 'rate' }],
  }])) };
  return data;
}

function compactInput() {
  const data = editedInput();
  data.views.forEach(view => { view.sections[3].paragraphs.push('Read the bars as counts, not rates.'); });
  data.presentation.visuals[0].chart_types = [{ knowledge_id: 'rate', label: { en: 'Rate plot', 'zh-CN': '率图' } }];
  data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
  data.readingEditor.map = { nodes: [{ id: 'estimate', stage: 'measurement' }, { id: 'burden', stage: 'finding', primary: true }] };
  Object.values(data.readingEditor.languages).forEach(language => { language.visuals = [{ id: 'fig-1', title: 'Figure 1 Burden', notes: [{ section_id: 'findings', paragraph_index: 2 }] }]; });
  return data;
}

test('compact rendering preserves partial panel coverage when the supplied chart types are identical', () => {
  const data = compactInput();
  const [visual] = data.presentation.visuals;
  visual.caption = { en: 'a, First outcome. b, Second outcome. c, Third outcome.', 'zh-CN': 'a，第一项结果。b，第二项结果。c，第三项结果。' };
  visual.chart_types = ['a', 'b'].map(panel => ({ ...visual.chart_types[0], panel }));

  const { notes } = renderReadingFirstObsidian(data);
  const en = notes[0].content.split('\n').find(line => line.startsWith('**Chart type**'));
  const zh = notes[1].content.split('\n').find(line => line.startsWith('**图型**'));
  assert.match(en, /a: \[Rate plot\].*b: \[Rate plot\]/);
  assert.match(zh, /a: \[率图\].*b: \[率图\]/);
});

test('chart types carrying only a localized panel_label keep their panel prefix', () => {
  const data = compactInput();
  const [visual] = data.presentation.visuals;
  visual.chart_types = [{ ...visual.chart_types[0], panel_label: { en: 'b, d', 'zh-CN': 'b、d' } }];

  const { notes } = renderReadingFirstObsidian(data);
  const en = notes[0].content.split('\n').find(line => line.startsWith('**Chart type**'));
  const zh = notes[1].content.split('\n').find(line => line.startsWith('**图型**'));
  assert.match(en, /b, d: \[Rate plot\]/);
  assert.match(zh, /b、d: \[率图\]/);
});

test('reading editor preserves uppercase research-map IDs and their relations in both languages', () => {
  const data = compactInput();
  data.presentation.map.steps[0].id = 'D1';
  data.presentation.map.findings[0].id = 'F1';
  data.presentation.map.relations = [{ step_id: 'D1', finding_id: 'F1' }];
  data.readingEditor.map.nodes = [{ id: 'D1', stage: 'measurement' }, { id: 'F1', stage: 'finding', primary: true }];

  const result = renderReadingFirstObsidian(data);
  for (const note of result.notes) {
    const map = note.content.match(/```mermaid\n([\s\S]*?)\n```/)[1];
    assert.match(map, /D1\["/);
    assert.match(map, /F1\["/);
    assert.match(map, /D1 --> F1/);
    assert.match(map, /class F1 primary/);
  }
  assert.equal(data.presentation.map.steps[0].id, 'D1');
  assert.equal(data.presentation.map.findings[0].id, 'F1');
});

test('reading editor renders omitted findings as bilingual section links', () => {
  const data = compactInput();
  data.presentation.map.findings.push({ id: 'other', label: { en: 'Other finding', 'zh-CN': '其他发现' }, section_id: 'findings' });
  const notes = renderReadingFirstObsidian(data).notes;
  assert.match(notes.find(note => note.language === 'en').content, /Findings not shown in the map: \[Other finding\]\(#/);
  assert.match(notes.find(note => note.language === 'zh-CN').content, /未画入导图的发现：\[其他发现\]\(#/);
});

for (const coverage of ['inventory', 'chart', 'inline']) test(`shared knowledge ${coverage} covers a node without repetitive body placements`, () => {
  const data = coverage === 'inventory' ? editedInput() : writerInput();
  data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.views.forEach(view => {
    view.placements.knowledge = [];
    if (coverage !== 'inline') view.sections[2].paragraphs[1] = 'The study estimates rates.';
  });
  if (coverage === 'inventory') {
    data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
    Object.values(data.readingEditor.languages).forEach(language => { language.methods = language.methods.filter(method => method.knowledge_id); });
  }
  if (coverage === 'chart') data.presentation.visuals[0].chart_types = [{ knowledge_id: 'rate', label: { en: 'Rate plot', 'zh-CN': '率图' } }];
  const result = renderReadingFirstObsidian(data);
  assert.equal(result.supportNotes.length, 1);
  assert.doesNotMatch(result.notes[0].content, /Method background:/);
});

test('shared knowledge rejects actual orphan nodes and requires explicit paper fact placement', () => {
  const data = writerInput(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.views.forEach(view => { view.placements.knowledge = []; view.sections[2].paragraphs[1] = 'No generic links.'; });
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_PLACEMENT_INVALID' });
  data.views.forEach(view => { view.sections[2].paragraphs[1] = '[fact](apa-knowledge:rate)'; });
  data.presentation.knowledge[0].source_kind = 'paper-fact';
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_PLACEMENT_INVALID' });
});

test('shared visual resources expose immutable source/page/crop provenance for review', () => {
  const data = writerInput(); data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.presentation.visuals[0].crop = { source_sha256: 'a'.repeat(64), page: 2, bbox: [10, 20, 500, 600], rotation: 90 };
  const result = renderReadingFirstObsidian(data);
  assert.deepEqual(result.visual_resources[0].crop, data.presentation.visuals[0].crop);
  assert.equal(result.visual_resources[0].path, data.presentation.visuals[0].path);
  result.visual_resources[0].crop.bbox[0] = 12;
  assert.equal(data.presentation.visuals[0].crop.bbox[0], 10);
});

test('editor adds numbered reading hierarchy, meaningful inventory, takeaway and selective emphasis without replacing prose', () => {
  const result = renderReadingFirstObsidian(editedInput());
  const note = result.notes[0].content;
  assert.match(note, /^## 1\. Abstract$/m);
  assert.match(note, /^### 2\.1 design details$/m);
  assert.match(note, /^### 3\.1 Methods and concepts at a glance$/m);
  assert.match(note, /^> \[!info\] Counts\n> \*\*Principle\*\*: Counts describe the total burden\./m);
  assert.match(note, /^> \[!info\] Standardisation$/m);
  assert.match(note, /\*\*Use in this study\*\*: The study reports burden\./);
  assert.match(note, /\[Shared explanation\]\(\.\.\/methods\//);
  assert.match(note, /^### 3\.2 methods details$/m);
  assert.match(note, /^### 4\.1 findings details$/m);
  assert.match(note, /\*\*Population and rate\.\*\* Rates and counts answer different questions\./);
  assert.match(note, /> \[!summary\] Key point\n> The comparison depends on the measure\./);
  assert.match(note, /The \*\*total burden increased\*\*, while the standardised rate was lower\./);
  assert.doesNotMatch(note, /^#### /m);
  assert.ok(note.indexOf('## Reading overview') < note.indexOf('## 1. Abstract'));
  assert.match(note, /\^rf-findings/);
  assert.match(note, /\^rf-visual-fig-1/);
  // Program validation establishes target existence, not native Obsidian click acceptance.
  const validation = validateReadingFirstPreviewFiles([...result.notes, ...result.supportNotes, ...result.assetPaths.map(path => ({ path, bytes: Buffer.from('resource') }))]);
  assert.equal(validation.status, 'passed');
  assert.equal(validation.native_obsidian, 'not_run');
});

test('editor metadata is optional and cannot silently apply to changed Writer prose', () => {
  const data = editedInput();
  data.views[0].sections[3].paragraphs[0] += ' Changed.';
  assert.throws(() => renderReadingFirstObsidian(data), { code: 'READING_FIRST_EDITOR_FINGERPRINT_INVALID' });
  delete data.readingEditor;
  assert.doesNotMatch(renderReadingFirstObsidian(data).notes[0].content, /## 1\. ABSTRACT/);
});


test('editor preserves existing strong emphasis without double-wrapping the selected span', () => {
  const data = editedInput();
  data.views.forEach(view => { view.sections[3].paragraphs[0] = 'The **total burden increased**, while the standardised rate was lower.'; });
  data.readingEditor.views_fingerprint = readingFirstViewsFingerprint(data.views);
  const note = renderReadingFirstObsidian(data).notes[0].content;
  assert.match(note, /The \*\*total burden increased\*\*, while/);
  assert.doesNotMatch(note, /\*{4}/);
});


test('local destinations preserve Obsidian URI reserved punctuation in both languages', () => {
  const data = editedInput();
  data.presentation.bibliography.title = 'Health, CD8+ & lipid';
  data.presentation.source_pdf = 'Raw/中文, CD8+ & lipid (original).pdf';
  data.presentation.visuals[0].path = 'Figures/paper/table, CD8+ & lipid (1).png';
  const result = renderReadingFirstObsidian(data);
  for (const note of [...result.notes, ...result.supportNotes]) {
    for (const match of note.content.matchAll(/\]\(([^)\n]+)\)/g)) {
      if (/^https?:/.test(match[1])) continue;
      assert.doesNotMatch(match[1], /%(?:2C|2B|26|3A)/i);
    }
  }
  assert.match(result.notes[0].content, /,%20CD8\+%20&%20lipid%20%28original%29\.pdf/);
  assert.equal(validateReadingFirstPreviewFiles([...result.notes, ...result.supportNotes,
    ...result.assetPaths.map(path => ({ path, bytes: Buffer.from('resource') }))]).status, 'passed');
});

test('editor encodes parentheses in visual headings and resource paths without changing displayed titles', () => {
  const data = editedInput();
  data.presentation.visuals[0].label = { en: 'Table 2 (1/2)', 'zh-CN': '表2（1/2）' };
  data.presentation.visuals[0].path = 'Figures/paper/table (1).png';
  data.presentation.source_pdf = 'Raw/paper (original).pdf';
  const result = renderReadingFirstObsidian(data);
  const note = result.notes[0].content;
  assert.match(note, /^\*\*Table 2 \(1\/2\)\*\* · \[Original p\. 2\]/m);
  assert.match(note, /^- \[Table 2 \(1\/2\)\]\(#\^rf-visual-fig-1\)$/m);
  assert.match(note, /Figures\/paper\/table%20%281%29\.png/);
  assert.match(note, /Raw\/paper%20%28original%29\.pdf/);
  const validation = validateReadingFirstPreviewFiles([...result.notes, ...result.supportNotes, ...result.assetPaths.map(path => ({ path, bytes: Buffer.from('resource') }))]);
  assert.equal(validation.status, 'passed');
});

for (const shared of [false, true]) {
  const setup = () => {
    const data = input();
    if (shared) data.presentation.knowledge_layout = 'shared-bilingual-1.0';
    return data;
  };
  test(`stable identity reuses differently worded paper knowledge (${shared ? 'shared' : 'legacy'})`, () => {
    const data = setup();
    data.knowledgeRegistry = [{ id: 'registered-rate', canonical_key: 'age-standardisation', title: 'Earlier wording', aliases: ['Old wording'], path: 'Wiki/methods/registered-rate.md', content: '# Human explanation\n' }];
    Object.assign(data.presentation.knowledge[0], { title: { en: 'Adjusted incidence: age / population', 'zh-CN': '调整发生率：年龄 / 人群' }, aliases: [] });
    const result = renderReadingFirstObsidian(data);
    assert.equal(result.knowledgeProposals[0].path, 'Wiki/methods/registered-rate.md');
    result.notes.forEach(note => assert.match(note.content, /registered-rate\.md/));
    if (shared) assert.ok(result.supportNotes[0].content.startsWith('# Human explanation\n'));
  });
  test(`name matching follows the current shared or legacy policy (${shared ? 'shared' : 'legacy'})`, () => {
    for (const row of [{ id: 'different-id', canonical_key: 'other-key', title: 'Age standardisation' }, { aliases: ['ASR'] }, { id: 'ASR' }, { title: 'age-standardisation' }]) {
      const data = setup();
      data.knowledgeRegistry = [{ ...row, path: 'Wiki/methods/unrelated.md', content: '# Human\n' }];
      if (shared) {
        const rendered = renderReadingFirstObsidian(data);
        assert.equal(rendered.knowledgeProposals.length, Number(Boolean(row.title)));
        assert.equal(rendered.knowledgeMergeCandidates?.length ?? 0, Number(Boolean(row.aliases)));
      } else if (row.id === 'ASR' || row.title === 'age-standardisation') {
        // A name matching a stable key (or vice versa) is not a candidate.
        assert.equal(renderReadingFirstObsidian(data).knowledgeProposals.length, 0);
      } else assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_KNOWLEDGE_IDENTITY_UNRESOLVED' });
    }
  });
  test(`stable identity wins incidental name collisions (${shared ? 'shared' : 'legacy'})`, () => {
    const data = setup();
    data.knowledgeRegistry = [
      { id: 'rate', title: 'Previous name', path: 'Wiki/methods/confirmed.md', content: '# Confirmed\n' },
      { id: 'unrelated', aliases: ['ASR'], path: 'Wiki/methods/unrelated.md', content: '# Unrelated\n' },
    ];
    assert.equal(renderReadingFirstObsidian(data).knowledgeProposals[0].path, 'Wiki/methods/confirmed.md');
    data.knowledgeRegistry.push({ canonical_key: 'age-standardisation', path: 'Wiki/methods/conflicting.md', content: '# Conflicting\n' });
    if (!shared) assert.throws(() => renderReadingFirstObsidian(data), { code: 'RF_OBSIDIAN_KNOWLEDGE_AMBIGUOUS' });
    else {
      const rendered = renderReadingFirstObsidian(data);
      assert.equal(rendered.knowledgeProposals.length, 0);
      assert.deepEqual(rendered.knowledgeMergeCandidates.map(row => row.registered_path), ['Wiki/methods/confirmed.md', 'Wiki/methods/conflicting.md']);
    }
  });
  test(`unmatched concepts produce fresh candidates (${shared ? 'shared' : 'legacy'})`, () => {
    const data = setup();
    data.presentation.knowledge[0].kind = 'concept';
    const result = renderReadingFirstObsidian(data);
    assert.equal(result.knowledgeProposals.length, 0);
    assert.equal(result.supportNotes.length, shared ? 1 : 2);
    result.supportNotes.forEach(note => assert.ok(note.path.startsWith('Wiki/concepts/')));
  });
}

test('shared Reading Editor retains an explained unlinked method in both language inventories', () => {
  const data = editedInput();
  data.presentation.knowledge_layout = 'shared-bilingual-1.0';
  data.readingEditor.languages['zh-CN'].methods[0].knowledge_ids = [];
  const result = renderReadingFirstObsidian(data);
  result.notes.forEach(note => {
    const counts = note.content.split('> [!info] Counts')[1].split('> [!info] Standardisation')[0];
    assert.match(counts, /Counts describe the total burden\./);
    assert.match(counts, /The study reports burden\./);
    assert.doesNotMatch(counts, /Shared explanation|共享讲解/);
    assert.match(note.content, /年龄标化\.md|%E5%B9%B4%E9%BE%84%E6%A0%87%E5%8C%96\.md/);
  });
});

test('complete original captions and footnotes remain beside images before separate Writer reading notes', () => {
  const data = writerInput();
  const captions = { en: 'Original caption. Full denominators and conditions.\n\nFootnotes: a, weighted estimate; b, reference group.', 'zh-CN': '原始表注。完整分母与条件。\n\n脚注：a，加权估计；b，参照组。' };
  data.presentation.visuals[0].caption = captions;
  data.views.forEach(view => {
    view.sections[3].paragraphs = ['Result context.', view.language === 'en' ? '**Reading notes:** Counts and rates answer different questions.' : '**阅读说明：**人数与率回答不同问题。'];
    view.placements.visuals[0].after_paragraph = 0;
  });
  const result = renderReadingFirstObsidian(data);
  result.notes.forEach((note, index) => {
    const language = data.views[index].language;
    assert.ok(note.content.includes(captions[language]));
    assert.ok(note.content.indexOf('![') < note.content.indexOf(captions[language]));
    assert.ok(note.content.indexOf(captions[language]) < note.content.indexOf(language === 'en' ? '**Reading notes:**' : '**阅读说明：**'));
  });
});

test('reading editor 1.3 retains full map and navigation with no folded content', () => {
  const data = compactInput();
  data.presentation.map.findings.push({ id: 'other', label: { en: 'Other finding', 'zh-CN': '其他发现' }, section_id: 'findings' });
  const next = renderReadingFirstObsidian(data).notes;
  for (let i = 0; i < next.length; i++) {
    assert.doesNotMatch(next[i].content, /^> \[![^\]]+\]-/m);
    assert.doesNotMatch(next[i].content, /<details\b/i);
    assert.doesNotMatch(next[i].content, /^#### /m);
    assert.match(next[i].content, /other|其他发现/i);
  }
});
test('research map accepts legacy from/to edge keys without changing nodes or edges', () => {
  const data = input();
  data.presentation.map.relations = [{ id: 'RM01', from: 'estimate', to: 'burden' }];
  const result = renderReadingFirstObsidian(data);
  for (const note of result.notes) {
    assert.match(note.content, /estimate --> burden/);
  }
  assert.equal(result.notes[0].content.includes('undefined'), false);
});


test('shared knowledge flattens language-specific aliases without mutating accepted inputs', () => {
  const aliases = { en: ['ASR', 'rate'], 'zh-CN': ['ASR', '标化率'] };
  const presentation = { knowledge_layout: 'shared-bilingual-1.0', knowledge: [{ aliases }] };
  assert.deepEqual(applyReadingFirstKnowledgeContent({ presentation }).knowledge[0].aliases, ['ASR', 'rate', '标化率']);
  assert.deepEqual(presentation.knowledge[0].aliases, aliases);
  assert.throws(() => applyReadingFirstKnowledgeContent({ presentation: { ...presentation, knowledge: [{ aliases: { en: 'ASR' } }] } }), /KNOWLEDGE_ALIASES_INVALID/);
});

test('short main figure reference resolves only to a uniquely numbered matching revision', () => {
  const data = writerInput();
  const figure = data.presentation.visuals[0];
  Object.assign(figure, { id: 'fig1-v2', source_id: 'paper', label: { en: 'Fig. 1', 'zh-CN': '图 1' } });
  for (const view of data.views) {
    view.placements.visuals[0].id = figure.id;
    view.sections[2].paragraphs[1] = view.sections[2].paragraphs[1].replace('apa-visual:fig-1', 'apa-visual:fig1');
  }
  for (const note of renderReadingFirstObsidian(data).notes) assert.match(note.content, /\[figure\]\(#\^rf-visual-fig1-v2\)/);
  figure.label.en = 'Fig. 2';
  assert.throws(() => renderReadingFirstObsidian(data), /RF_OBSIDIAN_REFERENCE_INVALID/);
});
