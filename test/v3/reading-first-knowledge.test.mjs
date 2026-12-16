import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { applyReadingFirstKnowledgeContent, assertSharedKnowledgeApplicationMirror, bindPublishedKnowledgeReferences, collectSharedKnowledgeApplications, draftReadingFirstKnowledgeComparisons, knowledgeFilename, matchReadingFirstKnowledgeIdentity, validateReadingKnowledgeDecisions, validateReadingScienceKnowledgeHandoff,
  registeredKnowledgeReference, renderSharedKnowledge } from '../../scripts/v3/reading-first-knowledge.mjs';
import { renderReadingFirstObsidian } from '../../scripts/v3/reading-first-obsidian.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

const item = { id: 'pie', kind: 'method', canonical_key: 'method:pie', title: { 'zh-CN': '饼图', en: 'Pie chart' }, source_kind: 'method-background', paragraphs: { 'zh-CN': ['中文'], en: ['English'] } };
const prior = { paper_id: 'bray', title: 'Bray 2024', targets: { 'zh-CN': 'Wiki/sources/Bray.zh-CN.md', en: 'Wiki/sources/Bray.en.md' } };
const currentTargets = { 'zh-CN': 'Wiki/translations/New.zh-CN.md', en: 'Wiki/sources/New.en.md' };
const start = '<!-- AUTO:START shared-knowledge -->';
const end = '<!-- AUTO:END shared-knowledge -->';
const before = '# Human heading\n\nPersonal notes before.\n\n';
const after = '\n\nPersonal notes after.\n';
const href = (from, to) => path.posix.relative(path.posix.dirname(from), to).split('/').map(encodeURIComponent).join('/');
function render(links, options = {}) {
  const state = Buffer.from(JSON.stringify({ item, applications: options.prior ?? [prior] })).toString('base64');
  const original = `${before}${start}\n<!-- KNOWLEDGE_STATE ${state} -->\n## 论文应用 / Paper applications\n\n${links}\n${end}${after}`;
  const result = renderSharedKnowledge({ item, knowledgeRegistry: [{ id: item.id, path: 'Wiki/methods/饼图.md', content: original }], paperTargets: options.targets ?? currentTargets, paperId: options.paperId ?? 'new', paperTitle: 'New paper', vaultPath: value => value, href });
  const content = result.note.content;
  const applications = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(content)[1], 'base64')).applications;
  return { content, applications };
}
const links = '- [Bray 2024 · 中文](../translations/Bray.zh-CN.md)\n- [Bray 2024 · English](../sources/Bray.en.md)';

test('renders both languages of a shared knowledge source as one link', () => {
  const source = { label: { 'zh-CN': '原始研究', en: 'Original study' }, url: 'https://example.org/paper' };
  const { note } = renderSharedKnowledge({
    item: { ...item, sources: [source] }, knowledgeRegistry: [], paperTargets: currentTargets,
    paperId: 'new', paperTitle: 'New paper', vaultPath: value => value, href,
  });
  assert.ok(note.content.includes('[原始研究 / Original study](https://example.org/paper)'));
});

test('uniquely matches registered exact, normalized, English and alias identities', () => {
  const target = 'Wiki/methods/另一术语.md';
  for (const [expected, terms] of [
    ['exact', { title: '饼图' }],
    ['normalized', { title: '饼　图' }],
    ['english', { title: '另一术语', title_en: 'PIE–CHART' }],
    ['alias', { title: '另一术语', registered_aliases: ['method:pie'] }],
  ]) {
    const match = matchReadingFirstKnowledgeIdentity({ item, knowledgeRegistry: [{ id: 'prior', path: target, ...terms }], vaultPath: value => value });
    assert.equal(match.tier, expected);
    assert.deepEqual(match.paths, [target]);
  }
});

test('matches localized and flat aliases without modifying the original knowledge item', () => {
  const aliases = { en: ['Wedge chart', 'Sector chart'], 'zh-CN': ['扇形图', 'Wedge chart'] };
  const incoming = { ...item, aliases };
  const target = 'Wiki/methods/Other.md';
  const registry = [{ id: 'existing', path: target, title: '其他术语', registered_aliases: ['扇形图'] }];
  const flat = { ...item, aliases: ['Wedge chart', 'Sector chart', '扇形图'] };
  assert.equal(matchReadingFirstKnowledgeIdentity({ item: incoming, knowledgeRegistry: registry }).tier, 'alias');
  assert.deepEqual(matchReadingFirstKnowledgeIdentity({ item: incoming, knowledgeRegistry: registry }),
    matchReadingFirstKnowledgeIdentity({ item: flat, knowledgeRegistry: registry }));
  const displayed = [{ ...registry[0], title: 'Sector chart', registered_aliases: [] }];
  assert.deepEqual(matchReadingFirstKnowledgeIdentity({ item: incoming, knowledgeRegistry: displayed }).candidate_paths, [target]);
  const projected = applyReadingFirstKnowledgeContent({
    presentation: { knowledge_layout: 'shared-bilingual-1.0', knowledge: [incoming] }, views: [],
  });
  assert.deepEqual(projected.knowledge[0].aliases, flat.aliases);
  assert.deepEqual(incoming.aliases, aliases);
  assert.throws(() => matchReadingFirstKnowledgeIdentity({ item: { ...item, aliases: { en: 'Wedge chart' } }, knowledgeRegistry: registry }),
    /RF_OBSIDIAN_KNOWLEDGE_ALIASES_INVALID/);
});

test('leaves ambiguous identities available as draft pairs and does not reuse a cross-kind match', () => {
  const match = matchReadingFirstKnowledgeIdentity({ item, vaultPath: value => value,
    knowledgeRegistry: [
      { title: '饼图', path: 'Wiki/methods/A.md' }, { title: '饼图', path: 'Wiki/methods/B.md' },
      { id: item.id, path: 'Wiki/concepts/C.md' },
    ] });
  assert.deepEqual(match.paths, []);
  assert.deepEqual(match.ambiguous_paths, ['Wiki/methods/A.md', 'Wiki/methods/B.md']);
});

test('definition BM25 adds an advisory pair without granting identity reuse', () => {
  const incoming = { ...item, paragraphs: { en: ['Wedges represent each category proportion in a circular display.'], 'zh-CN': ['扇区面积代表分类占比。'] } };
  const similar = { id: 'sector', title: '扇区面积比例图', path: 'Wiki/methods/扇区面积比例图.md', definitions: ['A circular display encodes category proportion by wedge area.'] };
  const unrelated = { id: 'prior', title: '其他统计量', path: 'Wiki/methods/其他统计量.md', definitions: ['Poisson regression estimates a count.'] };
  const knowledgeRegistry = [unrelated, similar];
  const match = matchReadingFirstKnowledgeIdentity({ item: incoming, knowledgeRegistry });
  assert.deepEqual(match.paths, []);
  const drafts = draftReadingFirstKnowledgeComparisons({ item: incoming, knowledgeRegistry, match, target: 'Wiki/methods/饼图.md' });
  assert.deepEqual(drafts.map(row => [row.status, row.registered_path, row.reasons]), [['draft', similar.path, ['definition-bm25']]]);
  assert.deepEqual(drafts[0].registered_definition, similar.definitions);
});

test('1.3 reuses the same chart across directories and preserves competing identities', () => {
  const node = {
    id: 'chart-forest-plot', canonical_key: 'method:chart-forest-plot', title: '森林图', title_en: 'Forest plot',
    path: 'Wiki/methods/森林图.md', content: '# Forest plot\n\nKeep the existing definition.\n', current_content: true,
  };
  const proposed = { ...item, kind: 'concept', id: 'forest-plot', canonical_key: 'forest-plot', title: { en: 'Forest plot', 'zh-CN': '森林图' } };
  let knowledgeRegistry = [node];
  const knowledgeIdentityProfile = 'reading-revision-1.3';
  let identityMatch = matchReadingFirstKnowledgeIdentity({ item: proposed, knowledgeRegistry, knowledgeIdentityProfile });
  assert.deepEqual(identityMatch.paths, [node.path]);
  const { note, proposal } = renderSharedKnowledge({ item: proposed, identityMatch, knowledgeRegistry, knowledgeIdentityProfile,
    paperTargets: currentTargets, paperId: 'new', paperTitle: 'New paper', vaultPath: value => value, href });
  assert.equal(note.path, node.path);
  assert.equal(proposal.path, node.path);
  assert.match(note.content, /Keep the existing definition/u);
  assert.match(note.content, /New paper · English/u);
  assert.match(note.content, /New paper · 中文/u);
  const duplicate = { ...node, id: 'second-forest-plot', canonical_key: 'concept:second-forest-plot', path: 'Wiki/concepts/森林图.md' };
  knowledgeRegistry = [node, duplicate];
  identityMatch = matchReadingFirstKnowledgeIdentity({ item: proposed, knowledgeRegistry, knowledgeIdentityProfile });
  assert.deepEqual(identityMatch.ambiguous_paths, [duplicate.path, node.path]);
  assert.deepEqual(identityMatch.paths, []);
  const explicit = matchReadingFirstKnowledgeIdentity({
    item: { ...proposed, canonical_key: node.canonical_key }, knowledgeRegistry, knowledgeIdentityProfile,
  });
  assert.deepEqual(explicit.paths, [node.path]);
  assert.deepEqual(explicit.duplicate_paths, [duplicate.path]);
  assert.deepEqual(draftReadingFirstKnowledgeComparisons({ item: proposed, knowledgeRegistry, match: explicit,
    target: node.path, knowledgeIdentityProfile }).map(row=>[row.registered_path,row.reasons]), [[duplicate.path,['duplicate-bilingual-name']]]);
  const sameName = { ...proposed, title: { ...proposed.title, en: 'Forest inventory' } };
  const unresolved = matchReadingFirstKnowledgeIdentity({ item: sameName, knowledgeRegistry: [node], knowledgeIdentityProfile });
  assert.deepEqual(unresolved.paths, []);
  assert.deepEqual(unresolved.candidate_paths, [node.path]);
  assert.equal(unresolved.candidate_reason, 'conflicting-name');
});

test('1.3 proposes related explanations across methods and concepts without assigning identity', () => {
  const registry = [{ id: 'sector', title: 'Circular display', path: 'Wiki/concepts/Circular display.md',
    definitions: ['A circular display encodes category proportion by wedge area.'] }];
  const incoming = { ...item, paragraphs: { en: ['Wedges represent category proportion in a circular display.'], 'zh-CN': ['扇区面积代表分类占比。'] } };
  const knowledgeIdentityProfile = 'reading-revision-1.3';
  const match = matchReadingFirstKnowledgeIdentity({ item: incoming, knowledgeRegistry: registry, knowledgeIdentityProfile });
  assert.deepEqual(match.paths, []);
  assert.deepEqual(draftReadingFirstKnowledgeComparisons({ item: incoming, knowledgeRegistry: registry, match,
    target: 'Wiki/methods/饼图.md', knowledgeIdentityProfile }).map(row => row.registered_path), [registry[0].path]);
});

test('knowledge decisions distinguish split reuse, matched reuse and corrections to the current rendered output', () => {
  const a = 'Wiki/methods/Enrichment.md', b = 'Wiki/methods/Single sample enrichment.md';
  const entries = [
    { knowledge_id: 'combined-workflow', mode: 'paper-specific' },
    { knowledge_id: 'enrichment', mode: 'reused', registered_path: a },
    { knowledge_id: 'single-sample', mode: 'reused', registered_path: b },
    { knowledge_id: 'case-study', mode: 'created', candidate_paths: [a] },
  ];
  const decisions = entries.map((entry, index) => ({
    knowledge_id: entry.knowledge_id, decision: ['split-reuse', 'reuse', 'reuse', 'related-independent'][index],
    compared_paths: [[a,b], [a], [b], [a]][index], target_paths: [[a,b], [a], [b], []][index],
    reason: 'The paper distinguishes the applications and general operating conditions.', affected_locations: ['methods#analysis'],
  }));
  assert.deepEqual(validateReadingKnowledgeDecisions({ decisions, entries }), decisions);
  for (const issue_id of ['issue-1','issue-01','issue-2']) {
    const invalid=structuredClone(decisions);
    invalid[0].issue_id=issue_id;
    assert.throws(()=>validateReadingKnowledgeDecisions({decisions:invalid,entries,issues:[
      {severity:'minor',kind:'knowledge-identity',repair_scope:{knowledge_ids:['combined-workflow']}},
    ]}),{code:'READING_FIRST_KNOWLEDGE_DECISIONS_INVALID'});
  }
  decisions[3] = { ...decisions[3], decision: 'reuse', target_paths: [a] };
  assert.throws(() => validateReadingKnowledgeDecisions({ decisions, entries }), error =>
    error.code === 'READING_FIRST_KNOWLEDGE_DECISIONS_INVALID'
      && error.details.errors[0].reason === 'material-knowledge-identity-issue-required');
  decisions[3].issue_id = 'issue-1';
  assert.deepEqual(validateReadingKnowledgeDecisions({ decisions, entries, issues: [
    { severity: 'material', kind: 'knowledge-identity', repair_scope: { knowledge_ids: ['case-study'] } },
  ] }), decisions);
});

test('Review compares the assigned shared identities and verifies additional catalog paths before accepting targets', () => {
  const a='Wiki/methods/森林图.md', b='Wiki/concepts/森林图.md', missing='Wiki/methods/Unregistered.md';
  const registry=[a,b].map((path,index)=>({path,in_catalog:true,content_sha256:'sha256:'+String(index).repeat(64)}));
  const entry={knowledge_id:'forest',mode:'created',candidate_paths:[a]};
  const base={knowledge_id:'forest',decision:'new',compared_paths:[a],target_paths:[],reason:'A separate definition.',affected_locations:['methods']};
  const check=(decision,options={})=>validateReadingKnowledgeDecisions({entries:[entry],registry,decisions:[{...base,...decision}],...options});
  const reject=(decision,options)=>assert.throws(()=>check(decision,options),{code:'READING_FIRST_KNOWLEDGE_DECISIONS_INVALID'});
  const lookup={path:b,sha256:registry[1].content_sha256,reason:'The concept describes a different estimand.'};
  const issues=[{severity:'material',kind:'knowledge-identity',repair_scope:{knowledge_ids:['forest']}}];
  const reuse={decision:'reuse',compared_paths:[a,b],target_paths:[b],catalog_comparisons:[lookup],issue_id:'issue-1'};
  check({});
  check({compared_paths:[]},{entries:[{...entry,candidate_paths:[]}]});
  check(reuse,{issues});
  reject({compared_paths:[missing]},{registry:undefined});
  reject({compared_paths:[b],catalog_comparisons:[lookup]});
  reject({compared_paths:[a,missing]});
  reject({},{registry:[{...registry[0],unavailable:true}]});
  reject({...reuse,compared_paths:[a],catalog_comparisons:[]},{issues});
  reject({...reuse,catalog_comparisons:[{...lookup,sha256:registry[0].content_sha256}]},{issues});
  reject(reuse,{issues,registry:[registry[0],{...registry[1],in_catalog:false}]});
  reject(reuse,{issues,registry:[registry[0],{...registry[1],unavailable:true}]});
  reject({decision:'reuse',target_paths:[a]},{entries:[{...entry,mode:'reused',registered_path:a,registered_sha256:'stale'}]});
  const split={decision:'split-reuse',compared_paths:[a,b],target_paths:[a,b]};
  const local={entries:[{knowledge_id:'forest',mode:'paper-specific'}],reusedPaths:[a,b]};
  check(split,local);
  reject(split,{...local,registry:[registry[0]]});
  reject({...split,issue_id:'issue-1'},local);
  reject({...split,compared_paths:[a]},local);
});

test('Integrator splits a proposal into reusable nodes and keeps the study-specific protocol in the bilingual paper', () => {
  const topics = [
    { id:'gene-set', canonical_key:'method:gene-set', title:{ en:'Gene set enrichment', 'zh-CN':'基因集富集' } },
    { id:'sample-gene-set', canonical_key:'method:sample-gene-set', title:{ en:'Single sample enrichment', 'zh-CN':'单样本富集' } },
    { id:'paper-protocol', canonical_key:'paper-protocol', title:{ en:'Study protocol', 'zh-CN':'本文流程' } },
  ].map((row,index)=>({...row, kind:'concept', source_kind:index<2?'method-background':'paper-fact',
    placements:[{section_id:'methods'}], paragraphs:{en:[index===2?'Only the study used this sequence of steps.':'An independent procedure.'],
      'zh-CN':[index===2?'只有本研究采用该步骤次序。':'可单独使用的操作方法。']}}));
  const registry = topics.slice(0,2).map(topic=>({id:topic.id, canonical_key:topic.canonical_key, title:topic.title['zh-CN'], title_en:topic.title.en,
    path:'Wiki/methods/' + topic.title['zh-CN'] + '.md', content:'# ' + topic.title.en + '\n\nExisting definition.\n'}));
  const presentation = {schema_version:'reading-first-obsidian-1.0', knowledge_layout:'shared-bilingual-1.0',
    bibliography:{ title:{en:'Synthetic study','zh-CN':'合成研究'}, first_author:'Synthetic', year:2026 },
    source_pdf:'Raw/synthetic.pdf', sections:[{ id:'methods', indices:{en:0,'zh-CN':0} }], visuals:[], knowledge:topics};
  const views = ['en','zh-CN'].map(language=>({language,sections:[{heading:language==='en'?'Methods':'方法', paragraphs:[
    language==='en'?'Combined analysis for this study.':'本研究的组合分析。']}]}));
  const paths=registry.map(row=>row.path);
  const handoff = [{proposal_id:'enrichment-chain', disposition:'split-reuse', knowledge_ids:topics.slice(0,2).map(row=>row.id),
    compared_paths:paths,target_paths:paths,reason:'Reusable operations answer separate analysis questions.',
    section_ids:['methods'],visual_ids:[]},
  {proposal_id:'study-protocol',disposition:'separate-application',knowledge_ids:['paper-protocol'], compared_paths:[], target_paths:[],
    reason:'The ordering is specific to this paper.',section_ids:['methods'],visual_ids:[]}];
  assert.doesNotThrow(()=>validateReadingScienceKnowledgeHandoff({handoff,presentation,catalog:{rows:registry}}));
  const wrong = structuredClone(handoff);
  wrong[0].knowledge_ids.pop();
  assert.throws(()=>validateReadingScienceKnowledgeHandoff({handoff:wrong,presentation,catalog:{rows:registry}}), /SCIENCE_KNOWLEDGE_HANDOFF_INVALID/);
  const candidate = renderReadingFirstObsidian({ identity:{paper_id:'pap_'+'a'.repeat(32),run_id:'run_'+'a'.repeat(32),analysis_revision:'rev_'+'a'.repeat(32)},
    views,presentation,knowledgeRegistry:registry,knowledgeIdentityProfile:'reading-revision-1.3' });
  assert.deepEqual(candidate.supportNotes.map(row=>row.path),paths);
  for(const note of candidate.notes) {
    for(const node of registry) assert.ok(decodeURIComponent(note.content).includes('../methods/' + path.posix.basename(node.path)));
    assert.ok(note.content.includes(topics[2].paragraphs[note.language][0]));
  }
});

test('preserves a prior paper relocated visible target in the candidate and hidden state', () => {
  const { content, applications } = render(links);
  assert.equal(applications.find(row => row.paper_id === 'bray').targets['zh-CN'], 'Wiki/translations/Bray.zh-CN.md');
  assert.match(content, /\[Bray 2024 · 中文\]\(\.\.\/translations\/Bray\.zh-CN\.md\)/);
  assert.ok(content.startsWith(before));
  assert.ok(content.endsWith(after));
});

test('collects shared application sections from bilingual writer declarations and expanded editor inputs', () => {
  const presentation = { knowledge_layout: 'shared-bilingual-1.0', knowledge: [item],
    visuals: [{ id: 'figure', chart_types: [{ knowledge_id: item.id }] }] };
  const applications = ['practice', 'figure-result'];
  const views = Object.entries(item.paragraphs).map(([language, paragraphs]) => ({
    language,
    sections: [
      { id: 'practice', heading: language === 'en' ? 'Measure composition' : '测量组成', paragraphs: ['Example.'] },
      { id: 'figure-result', heading: language === 'en' ? 'Display composition' : '呈现组成', paragraphs: ['Figure description.'] },
      { id: 'other', heading: 'Unrelated', paragraphs: ['Unrelated discussion.'] },
    ],
    knowledge_content: [{ id: item.id, paragraphs, application_section_ids: applications.slice() }],
    placements: { knowledge: [{ id: item.id, section_id: 'practice' }], visuals: [{ id: 'figure', section_id: 'figure-result' }] },
  }));
  const expected = [
    { id: 'practice', headings: { 'zh-CN': '测量组成', en: 'Measure composition' } },
    { id: 'figure-result', headings: { 'zh-CN': '呈现组成', en: 'Display composition' } },
  ];
  const withKnowledge = applyReadingFirstKnowledgeContent({ presentation, views });
  assert.deepEqual(withKnowledge.knowledge[0], item);
  assert.doesNotThrow(() => assertSharedKnowledgeApplicationMirror(...views));
  assert.deepEqual(collectSharedKnowledgeApplications({ item, presentation, views }), expected);
  views[0].knowledge_content[0].application_section_ids.reverse();
  assert.throws(() => assertSharedKnowledgeApplicationMirror(...views), { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' });
  assert.throws(() => collectSharedKnowledgeApplications({ item, presentation, views }), { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' });
  for (const view of views) view.knowledge_content[0].application_section_ids = ['other'];
  assert.throws(() => applyReadingFirstKnowledgeContent({ presentation, views: views.slice(0, 1) }), { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' });
  assert.throws(() => collectSharedKnowledgeApplications({ item, presentation, views }), { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' });

  for (const view of views) delete view.knowledge_content[0].application_section_ids;
  assert.equal(collectSharedKnowledgeApplications({ item, presentation, views }), undefined);
  const editor = { languages: Object.fromEntries(views.map(({ language }) => [language, {
    methods: [{ knowledge_ids: [item.id], section_ids: ['practice'], explanation: 'Reusable explanation.' }],
  }])) };
  for (const view of views) view.placements.knowledge = [];
  assert.deepEqual(collectSharedKnowledgeApplications({ item, presentation, views, editor }), expected);
});

test('renders localized section links and preserves them across publication, relocation and later reuse', () => {
  const applicationSections = [
    { id: 'practice', headings: { 'zh-CN': '测量组成', en: 'Measure composition' } },
    { id: 'figure-result', headings: { 'zh-CN': '呈现组成', en: 'Display composition' } },
  ];
  const options = { item, knowledgeRegistry: [], paperTargets: prior.targets, paperId: prior.paper_id, paperTitle: prior.title,
    vaultPath: value => value, href };
  const content = renderSharedKnowledge({ ...options, applicationSections }).note.content;
  assert.match(content, /\[Bray 2024 · 中文 · 测量组成\]\(\.\.\/sources\/Bray\.zh-CN\.md#\^rf-practice\)/);
  assert.match(content, /\[Bray 2024 · English · Display composition\]\(\.\.\/sources\/Bray\.en\.md#\^rf-figure-result\)/);
  const published = bindPublishedKnowledgeReferences(content, { paperId: prior.paper_id, registeredPapers: new Set([prior.paper_id]) }).content;
  const relocated = published.replaceAll('../sources/Bray.zh-CN.md', '../translations/Bray.zh-CN.md');
  const knowledgeRegistry = [{ id: item.id, path: 'Wiki/methods/饼图.md', content: relocated + after, current_content: true }];
  const later = renderSharedKnowledge({ ...options, knowledgeRegistry, paperTargets: currentTargets, paperId: 'new', paperTitle: 'New paper',
    applicationSections }).note.content;
  assert.match(later, /\[Bray 2024 · 中文 · 测量组成\]\(\.\.\/translations\/Bray\.zh-CN\.md#\^rf-practice\)/);
  assert.match(later, /\[New paper · 中文 · 呈现组成\]\(\.\.\/translations\/New\.zh-CN\.md#\^rf-figure-result\)/);
  assert.ok(later.endsWith(after));
  const history = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(later)[1], 'base64')).applications[0];
  assert.deepEqual(history.sections, applicationSections);
  assert.equal(history.targets['zh-CN'], 'Wiki/translations/Bray.zh-CN.md');
});

test('2.3 Translation cannot invent application sections absent from the accepted Writer view', async t => {
  await assert.rejects(reviewedReadingFirstFixture(t, {
    methodsFirst: true,
    transformTranslation(view) {
      return { ...view, knowledge_content: [{ id: 'method', paragraphs: ['可复用的方法说明。'], application_section_ids: ['methods'] }] };
    },
  }), { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' });
});

test('resolves only appended references when preserving a current shared note', () => {
  const historical = {
    ...item,
    paper_additions: [{
      paper_id: 'bray', title: prior.title,
      paragraphs: { en: ['[Cox model](apa-knowledge:old-cox-id)'], 'zh-CN': ['[Cox 模型](apa-knowledge:old-cox-id)'] },
    }],
  };
  const state = Buffer.from(JSON.stringify({ item: historical, applications: [prior] })).toString('base64');
  const visible = '## English\n\nA preserved [Cox model](Cox.md#English).';
  const original = `${before}${start}\n<!-- KNOWLEDGE_STATE ${state} -->\n${visible}\n${end}${after}`;
  const resolveReferences = value => {
    if (value.includes('apa-knowledge:old-cox-id')) throw new Error('RF_OBSIDIAN_REFERENCE_INVALID');
    return value.replace('apa-knowledge:cox', 'Cox.md');
  };
  const options = {
    item: { ...item, paragraphs: { ...item.paragraphs, en: ['New [Cox method](apa-knowledge:cox).'] } },
    knowledgeRegistry: [{ id: item.id, path: 'Wiki/methods/饼图.md', content: original, current_content: true }],
    paperTargets: currentTargets, paperId: 'new', paperTitle: 'New paper',
    vaultPath: value => value, href, resolveReferences,
  };
  const content = renderSharedKnowledge(options).note.content;
  assert.ok(content.includes(visible));
  assert.ok(content.includes('New [Cox method](Cox.md).'));
  const saved = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(content)[1], 'base64'));
  assert.deepEqual(saved.item.paper_additions[0], historical.paper_additions[0]);
  assert.throws(() => renderSharedKnowledge({
    ...options, item: { ...item, paragraphs: { ...item.paragraphs, en: ['New [broken reference](apa-knowledge:old-cox-id).'] } },
  }), /RF_OBSIDIAN_REFERENCE_INVALID/);
});

test('current paper targets override prior visible destinations', () => {
  const { content, applications } = render(links, { paperId: 'bray', targets: currentTargets });
  assert.deepEqual(applications[0].targets, currentTargets);
  assert.match(content, /\[New paper · 中文\]\(\.\.\/translations\/New\.zh-CN\.md\)/);
});

test('publication binds current entity IDs and keeps unresolvable legacy links visible', () => {
  const visible = 'Uses [visible legacy context](retired.md).';
  const legacy = { ...item, paragraphs: { ...item.paragraphs,
    en: ['[Retired concept](apa-knowledge:retired) and [Moved concept](apa-entity:kept_id)'] } };
  const original = '<!-- KNOWLEDGE_STATE ' + Buffer.from(JSON.stringify({ item: legacy, applications: [prior] })).toString('base64')
    + ' -->\n' + visible;
  const registry = [{ path: 'Wiki/concepts/new-path.md', entity_id: 'kept_id', registered_aliases: ['retired_id'] }];
  const resolve = (id, kind) => registeredKnowledgeReference(registry, id, kind)?.entity_id;
  const bound = bindPublishedKnowledgeReferences(original, {
    reused: true, resolveHistorical: resolve, resolveCurrent: resolve, registeredPapers: new Set(),
  });
  assert.ok(bound.content.endsWith(visible));
  assert.deepEqual(bound.unresolved, ['knowledge:retired', 'paper:bray']);
  const state = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(bound.content)[1], 'base64'));
  assert.deepEqual(state.item.paragraphs.en, ['Retired concept and [Moved concept](apa-entity:kept_id)']);
  assert.deepEqual(state.applications, [{ paper_id: 'bray', title: 'Bray 2024' }]);
  assert.equal(registeredKnowledgeReference(registry, 'retired_id', 'entity').path, 'Wiki/concepts/new-path.md');
});

test('publication disambiguates a historical ID using only its registered link in the original paragraph', () => {
  const historical = { ...item, paper_additions: [{ paper_id: 'bray', title: prior.title,
    paragraphs: { en: ['The regional plot uses [LD](apa-knowledge:ld) to group variants.'] } }] };
  const encoded = Buffer.from(JSON.stringify({ item: historical, applications: [prior] })).toString('base64');
  const preferred = 'The regional plot uses [LD](../concepts/%E4%BF%A1%E5%8F%B7.md#English) to group variants.';
  const other = 'The regional plot uses [LD](../concepts/general.md#English) to group variants.';
  const registry = [
    { id: 'ld', path: 'Wiki/concepts/general.md', entity_id: 'general' },
    { id: 'ld', path: 'Wiki/concepts/信号.md', entity_id: 'signal' },
    { id: 'unrelated', path: 'Wiki/concepts/unrelated.md', entity_id: 'unrelated' },
  ];
  const makeNote = visible => `${start}\n<!-- KNOWLEDGE_STATE ${encoded} -->\n\n${visible}\n\n${end}`;
  const resolve = (id, kind, visiblePath) => registeredKnowledgeReference(registry, id, kind, visiblePath)?.entity_id;
  const publish = original => bindPublishedKnowledgeReferences(`${original}\n\n${preferred}`, {
    paperId: 'new', reused: true, resolveHistorical: resolve, resolveCurrent: resolve,
    historicalSource: { path: 'Wiki/methods/plot.md', content: original },
  });
  const original = makeNote(`Other material uses [LD](../concepts/general.md).\n\n${preferred}`);
  const bound = publish(original);
  assert.deepEqual(bound.unresolved, []);
  const hidden = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/;
  const saved = JSON.parse(Buffer.from(hidden.exec(bound.content)[1], 'base64'));
  assert.equal(saved.item.paper_additions[0].paragraphs.en[0], 'The regional plot uses [LD](apa-entity:signal) to group variants.');
  assert.equal(bound.content.replace(hidden, ''), `${original}\n\n${preferred}`.replace(hidden, ''));

  for (const visible of [
    `${preferred}\n\n${other}`,
    `\`\`\`md\n${preferred}\n\`\`\``,
    preferred.replace('../concepts/%E4%BF%A1%E5%8F%B7.md', 'https://example.com/Wiki/concepts/general.md'),
    preferred.replace('%E4%BF%A1%E5%8F%B7.md', 'unrelated.md'),
  ]) {
    assert.deepEqual(publish(makeNote(visible)).unresolved, ['knowledge:ld']);
  }
});

test('publication binds a retired historical knowledge ID using its original registered link', () => {
  const paragraph = 'Use [time-dependent AUC](apa-knowledge:time-dependent-auc) at a fixed horizon.';
  const visible = paragraph.replace('apa-knowledge:time-dependent-auc', '../concepts/ROC%20AUC.md#English');
  const candidateVisible = paragraph.replace('apa-knowledge:time-dependent-auc', '../concepts/other.md#English');
  const legacy = { ...item, paragraphs: { ...item.paragraphs, en: [paragraph] } };
  const encoded = Buffer.from(JSON.stringify({ item: legacy, applications: [] })).toString('base64');
  const note = text => `${start}\n<!-- KNOWLEDGE_STATE ${encoded} -->\n\n${text}\n\n${end}`;
  const registry = [
    { id: 'time-dependent-roc-auc', path: 'Wiki/concepts/ROC AUC.md', entity_id: 'auc' },
    { id: 'other', path: 'Wiki/concepts/other.md', entity_id: 'other_entity' },
  ];
  const resolve = (id, kind, visiblePath) => registeredKnowledgeReference(registry, id, kind, visiblePath)?.entity_id;
  const result = bindPublishedKnowledgeReferences(note(candidateVisible), {
    reused: true, resolveCurrent: resolve, resolveHistorical: resolve,
    historicalSource: { path: 'Wiki/methods/plot.md', content: note(visible) },
  });
  assert.deepEqual(result.unresolved, []);
  const hidden = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/;
  const saved = JSON.parse(Buffer.from(hidden.exec(result.content)[1], 'base64'));
  assert.equal(saved.item.paragraphs.en[0], 'Use [time-dependent AUC](apa-entity:auc) at a fixed horizon.');
  assert.equal(result.content.replace(hidden, ''), note(candidateVisible).replace(hidden, ''));
});

test('publication binds a newly included historical application using its corresponding candidate paragraph', () => {
  const paragraph = 'The tracing panel uses a [Sankey diagram](apa-knowledge:sankey-diagram) to show label flow.';
  const visible = paragraph.replace('apa-knowledge:sankey-diagram', 'Sankey%20diagram.md#English');
  const makeNote = (value, addition = true) => {
    const state = { item: { ...item, paper_additions: addition ? [{ paper_id: 'bray', paragraphs: { en: [paragraph] } }] : [] }, applications: [] };
    const encoded = Buffer.from(JSON.stringify(state)).toString('base64');
    return `${start}\n<!-- KNOWLEDGE_STATE ${encoded} -->\n\n${value}\n\n${end}`;
  };
  const registry = [{ id: 'chart-sankey-diagram', path: 'Wiki/methods/Sankey diagram.md', entity_id: 'sankey' }];
  const resolve = (id, kind, visiblePath) => registeredKnowledgeReference(registry, id, kind, visiblePath)?.entity_id;
  const publish = (candidate, original) => bindPublishedKnowledgeReferences(makeNote(candidate), {
    paperId: 'new', reused: true, resolveCurrent: resolve, resolveHistorical: resolve,
    historicalSource: { path: 'Wiki/methods/tracing.md', content: original },
  });
  const original = makeNote('Common tracing definition.', false);
  const result = publish(visible, original);
  assert.deepEqual(result.unresolved, []);
  const hidden = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/;
  const saved = JSON.parse(Buffer.from(hidden.exec(result.content)[1], 'base64'));
  assert.equal(saved.item.paper_additions[0].paragraphs.en[0], 'The tracing panel uses a [Sankey diagram](apa-entity:sankey) to show label flow.');
  assert.equal(result.content.replace(hidden, ''), makeNote(visible).replace(hidden, ''));

  assert.deepEqual(publish(`${visible}\n\n${visible}`, original).unresolved, ['knowledge:sankey-diagram']);
  assert.deepEqual(publish(visible.replace('Sankey%20diagram.md', '../../Raw/Sankey.md'), original).unresolved, ['knowledge:sankey-diagram']);
  assert.deepEqual(publish(visible, makeNote(visible.replace('Sankey%20diagram.md', 'unregistered.md'))).unresolved, ['knowledge:sankey-diagram']);
  assert.deepEqual(publish(visible, makeNote(`${visible}\n\n${visible}`)).unresolved, ['knowledge:sankey-diagram']);
});

test('does not infer a target from duplicate or external matching links', () => {
  const repeated = render(`${links}\n- [Bray 2024 · 中文](../translations/Bray.zh-CN.md)`);
  assert.equal(repeated.applications[0].targets['zh-CN'], 'Wiki/sources/Bray.zh-CN.md');
  const external = render('- [Bray 2024 · 中文](https://example.com/Bray.zh-CN.md)');
  assert.equal(external.applications[0].targets['zh-CN'], 'Wiki/sources/Bray.zh-CN.md');
});

test('ignores code, other sections, and different paper or language identities', () => {
  const visible = '```md\n- [Bray 2024 · 中文](../translations/Bray.zh-CN.md)\n```\n'
    + '- [Other paper · 中文](../translations/Bray.zh-CN.md)\n'
    + '- [Bray 2024 · English](../translations/Bray.zh-CN.md)\n'
    + '## Other section\n- [Bray 2024 · 中文](../translations/Bray.zh-CN.md)';
  assert.equal(render(visible).applications[0].targets['zh-CN'], 'Wiki/sources/Bray.zh-CN.md');
});

test('does not infer a target if two prior papers have the same visible identity', () => {
  const other = { ...prior, paper_id: 'another' };
  const { applications } = render(links, { prior: [prior, other] });
  assert.equal(applications[0].targets['zh-CN'], 'Wiki/sources/Bray.zh-CN.md');
  assert.equal(applications[1].targets['zh-CN'], 'Wiki/sources/Bray.zh-CN.md');
});

test('derives a path-safe file name while the displayed title keeps its punctuation', () => {
  assert.equal(knowledgeFilename('谷氨酸脱氢酶 1（GDH1/GLUD1）'), '谷氨酸脱氢酶 1（GDH1–GLUD1）');
  assert.equal(knowledgeFilename('α-酮戊二酸作为 Fe(II)/2-酮戊二酸双加氧酶的共底物'), 'α-酮戊二酸作为 Fe(II)–2-酮戊二酸双加氧酶的共底物');
  assert.equal(knowledgeFilename('  . '), '');
  const titled = { ...item, id: 'gdh1', canonical_key: 'method:gdh1', title: { 'zh-CN': '谷氨酸脱氢酶 1（GDH1/GLUD1）', en: 'Glutamate dehydrogenase 1 (GDH1/GLUD1)' } };
  const options = { knowledgeRegistry: [], paperTargets: currentTargets, paperId: 'new', paperTitle: 'New paper', vaultPath: value => value, href };
  const { note } = renderSharedKnowledge({ ...options, item: titled });
  assert.match(note.path, /^Wiki\/methods\/谷氨酸脱氢酶 1（GDH1–GLUD1）--[0-9a-f]{12}\.md$/);
  assert.ok(note.content.includes('GDH1/GLUD1'), 'the visible heading keeps the original title');
  const twin = renderSharedKnowledge({ ...options, item: { ...titled, id: 'gdh1-twin' } }).note.path;
  assert.notEqual(twin, note.path, 'two rewritten titles never share one path');
});

test('still rejects a title that leaves nothing usable as a file name', () => {
  assert.throws(() => renderSharedKnowledge({
    item: { ...item, title: { 'zh-CN': '  . ', en: 'dots' } }, knowledgeRegistry: [], paperTargets: currentTargets,
    paperId: 'new', paperTitle: 'New paper', vaultPath: value => value, href,
  }), /RF_OBSIDIAN_KNOWLEDGE_INVALID/);
});
