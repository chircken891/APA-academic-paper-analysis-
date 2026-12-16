import { supportsStrictRevision } from '../lib/reading-profiles.mjs';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import YAML from 'yaml';
import { createLibraryBm25 } from '../lib/query-terms.mjs';
import { fingerprintV3Json } from './semantic-package-validator.mjs';

const languages = ['zh-CN', 'en'];
const normalized = value => typeof value === 'string' ? value.normalize('NFC').trim().toLowerCase() : '';
const fail = (code, details) => { throw Object.assign(new Error(code), { code, ...(details ? { details } : {}) }); };
const text = value => typeof value === 'string' && value.trim();
const heading = value => value.replace(/[\r\n#]/g, ' ').trim();
const knowledgeReference = /\[([^\]\r\n]+)\]\(apa-(knowledge|entity):([^)\s]+)\)/gu;

export const sharedKnowledgeKind = kind => kind === 'measure' || kind === 'measurement' ? 'concept' : kind;

export function registeredKnowledgeReference(registry, id, kind, visiblePath) {
  const unique = rows => rows.length === 1 ? rows[0] : undefined;
  const direct = registry.filter(row => !row.unavailable && row.entity_id === id);
  if (direct.length) return unique(direct);
  const aliases = registry.filter(row => !row.unavailable && row.registered_aliases?.includes(id));
  if (aliases.length) return unique(aliases);
  if (kind === 'knowledge') {
    const legacy = registry.filter(row => !row.unavailable && row.id === id);
    if (legacy.length > 1 && visiblePath) return unique(legacy.filter(row => (row.canonical_path ?? row.path) === visiblePath));
    if (legacy.length) return unique(legacy);
    if (visiblePath) return unique(registry.filter(row => !row.unavailable && (row.canonical_path ?? row.path) === visiblePath));
  }
}

/** Convert a published hidden state without rewriting any visible Markdown. */
export function bindPublishedKnowledgeReferences(content, { paperId, reused = false, resolveCurrent, resolveHistorical, registeredPapers, historicalSource }) {
  const unresolved = new Set();
  let originalParagraphs, candidateParagraphs;
  const next = content.replace(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/, (original, encoded) => {
    const state = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const bind = (value, current, application) => value.replace(knowledgeReference, (match, label, kind, id) => {
      let target = (current ? resolveCurrent : resolveHistorical)(id, kind);
      if (!target && !current && kind === 'knowledge' && historicalSource) {
        originalParagraphs ??= sharedKnowledgeParagraphs(historicalSource.content);
        const additionalParagraphs = application ? () => candidateParagraphs ??= sharedKnowledgeParagraphs(content) : undefined;
        const visiblePath = historicalKnowledgePath(originalParagraphs, historicalSource.path, value, id, additionalParagraphs);
        if (visiblePath) target = resolveHistorical(id, kind, visiblePath);
      }
      if (target) return '[' + label + '](apa-entity:' + target + ')';
      unresolved.add(kind + ':' + id);
      return label;
    });
    const bindItem = (item, current, application = false) => {
      const pairs = (value, map) => Object.fromEntries(Object.entries(value).map(([language, rows]) => [language, rows.map(map)]));
      const bindParagraph = value => bind(value, current, application);
      const paragraphs = values => values.map(bindParagraph);
      if (item.paragraphs) item.paragraphs = pairs(item.paragraphs, bindParagraph);
      if (item.sections) item.sections = pairs(item.sections, section => ({ ...section, paragraphs: paragraphs(section.paragraphs) }));
      for (const formula of item.formulas ?? []) {
        for (const language of languages) if (typeof formula.description?.[language] === 'string') {
          formula.description[language] = bindParagraph(formula.description[language]);
        }
      }
    };
    bindItem(state.item, !reused);
    for (const addition of state.item.paper_additions ?? []) bindItem(addition, addition.paper_id === paperId, true);
    if (registeredPapers) state.applications = state.applications.map(({ targets, ...application }) => {
      if (!registeredPapers.has(application.paper_id)) unresolved.add('paper:' + application.paper_id);
      return application;
    });
    const output = Buffer.from(JSON.stringify(state)).toString('base64');
    return output === encoded ? original : '<!-- KNOWLEDGE_STATE ' + output + ' -->';
  });
  return { content: next, unresolved: [...unresolved].sort() };
}

function knowledgeAliases(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'object') fail('RF_OBSIDIAN_KNOWLEDGE_ALIASES_INVALID');
  const groups = Object.entries(value);
  if (groups.some(([language, aliases]) => !languages.includes(language)
    || !Array.isArray(aliases) || !aliases.every(text))) fail('RF_OBSIDIAN_KNOWLEDGE_ALIASES_INVALID');
  return [...new Set(groups.flatMap(([, aliases]) => aliases))];
}

export function applyReadingFirstKnowledgeContent({ presentation, views }) {
  if (presentation?.knowledge_layout !== 'shared-bilingual-1.0') return presentation;
  const result = structuredClone(presentation);
  for (const item of result.knowledge ?? []) {
    if (item.aliases == null || Array.isArray(item.aliases)) continue;
    item.aliases = knowledgeAliases(item.aliases);
  }
  for (const view of views ?? []) {
    if (view.knowledge_content === undefined) continue;
    if (!languages.includes(view.language) || !Array.isArray(view.knowledge_content)) fail('RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID');
    const ids = new Set();
    for (const entry of view.knowledge_content) {
      const item = result.knowledge?.find(item => item.id === entry.id);
      if (!item || ids.has(entry.id) || Object.keys(entry).some(key => !['id', 'paragraphs', 'sections', 'application_section_ids'].includes(key)) || !Array.isArray(entry.paragraphs) || !entry.paragraphs.length || entry.paragraphs.some(value => !text(value))) fail('RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID');
      if (entry.application_section_ids !== undefined) {
        if (item.source_kind !== 'method-background') fail('RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID');
        assertApplicationSectionIds(item.id, entry.application_section_ids, view.sections.map(section => section.id),
          knowledgeUsedSections(item.id, view, presentation));
      }
      ids.add(entry.id);
      item.paragraphs ??= {}; item.paragraphs[view.language] = structuredClone(entry.paragraphs);
      if (entry.sections !== undefined) {
        if (!Array.isArray(entry.sections) || entry.sections.some(section => !text(section.heading) || !Array.isArray(section.paragraphs) || !section.paragraphs.length || section.paragraphs.some(value => !text(value)))) fail('RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID');
        item.sections ??= {}; item.sections[view.language] = structuredClone(entry.sections);
      }
    }
  }
  return result;
}

function knowledgeUsedSections(id, view, presentation, editor) {
  const visualIds = new Set((presentation.visuals ?? []).filter(visual => visual.chart_types?.some(type => type.knowledge_id === id)).map(visual => visual.id));
  return new Set([
    ...(editor?.languages[view.language].methods ?? []).filter(method => method.knowledge_id === id || method.knowledge_ids?.includes(id)).flatMap(method => method.section_ids),
    ...(view.placements?.knowledge ?? []).filter(placement => placement.id === id).map(placement => placement.section_id),
    ...(view.placements?.visuals ?? []).filter(placement => visualIds.has(placement.id)).map(placement => placement.section_id),
    ...view.sections.filter(section => section.paragraphs.some(paragraph => paragraph.includes(`](apa-knowledge:${id})`))).map(section => section.id),
  ]);
}

/** Keep accepted references that still have a place in this paper after a chart correction. */
export function chartRepairKnowledge({ presentation, views, editor, removedIds }) {
  const keep = new Set(presentation.knowledge.filter(item => !removedIds.has(item.id)).map(item => item.id));
  for (const id of removedIds) {
    if (presentation.visuals.some(item => item.chart_types?.some(type => type.knowledge_id === id))
      || views.some(view => knowledgeUsedSections(id, view, presentation, editor).size)) keep.add(id);
  }
  // A surviving explanation can itself use another node. Traverse only reachable references.
  for (const id of keep) {
    const source = presentation.knowledge.find(item => item.id === id);
    const definitions = [source, ...views.flatMap(view => view.knowledge_content?.filter(item => item.id === id) ?? [])];
    for (const definition of definitions.filter(Boolean)) {
      for (const [, , target] of JSON.stringify(definition).matchAll(knowledgeReference)) {
        if (removedIds.has(target)) keep.add(target);
      }
    }
  }
  return new Set([...removedIds].filter(id => !keep.has(id)));
}

/** Rebind the chart-driven application sections in the Writer's accepted baseline. */
export function applyChartRepairApplications({ view, presentation, changedCharts, retired }) {
  if (!view?.knowledge_content || !changedCharts.length) return view;
  const touched = new Map();
  for (const { id, removed, added } of changedCharts) {
    const section = view.placements.visuals.find(item => item.id === id)?.section_id;
    if (!section) continue;
    for (const [kind, ids] of [['removed', removed], ['added', added]]) {
      for (const id of ids) {
        if (!touched.has(id)) touched.set(id, { removed: new Set(), added: new Set() });
        touched.get(id)[kind].add(section);
      }
    }
  }
  return { ...view, knowledge_content: view.knowledge_content.flatMap(item => {
    if (retired.has(item.id)) return [];
    const changes = touched.get(item.id);
    if (!changes || !item.application_section_ids && !changes.added.size) return [item];
    const used = knowledgeUsedSections(item.id, view, presentation);
    const current = new Set(item.application_section_ids ?? used);
    for (const id of changes.removed) if (!used.has(id)) current.delete(id);
    for (const id of changes.added) current.add(id);
    const { application_section_ids, ...content } = item;
    const sections = view.sections.filter(section => current.has(section.id)).map(section => section.id);
    return [{ ...content, ...(sections.length ? { application_section_ids: sections } : {}) }];
  }) };
}

function failApplication(knowledgeId) {
  throw Object.assign(new Error('RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID'), {
    code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID',
    ...(knowledgeId ? { knowledge_id: knowledgeId } : {}),
  });
}

function assertApplicationSectionIds(knowledgeId, sections, sectionOrder, used) {
  if (!Array.isArray(sections) || !sections.length
    || sections.some((id, index) => !used.has(id) || !sectionOrder.includes(id)
      || index > 0 && sectionOrder.indexOf(id) <= sectionOrder.indexOf(sections[index - 1]))) failApplication(knowledgeId);
}

export function assertSharedKnowledgeApplicationMirror(source, translation) {
  const applications = view => (Array.isArray(view.knowledge_content) ? view.knowledge_content : [])
    .filter(item => item?.application_section_ids !== undefined)
    .map(item => [item.id, item.application_section_ids])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
  if (JSON.stringify(applications(source)) !== JSON.stringify(applications(translation))) failApplication();
}

/** Use accepted paper content to locate application details, without importing that content into a shared page. */
export function collectSharedKnowledgeApplications({ item, views, presentation, editor, expandedMethodIndex = false }) {
  const declarations = views.map(view => view.knowledge_content?.find(entry => entry.id === item.id)?.application_section_ids);
  const hasDeclaration = declarations.some(value => value !== undefined);
  const expandedEditor = views.some(view => editor?.languages[view.language].methods.some(method => text(method.explanation)));
  if (!expandedMethodIndex && !hasDeclaration && !expandedEditor) return undefined;
  const sectionOrder = views[0].sections.map(section => section.id);
  const usedSections = new Set(views.flatMap(view => [...knowledgeUsedSections(item.id, view, presentation, editor)]));
  const sections = hasDeclaration ? declarations[0] : sectionOrder.filter(id => usedSections.has(id));
  if (hasDeclaration && declarations.some(value => JSON.stringify(value) !== JSON.stringify(sections))) failApplication(item.id);
  assertApplicationSectionIds(item.id, sections, sectionOrder, usedSections);
  return sections.map(id => ({
    id,
    headings: Object.fromEntries(views.map(view => [view.language, view.sections.find(section => section.id === id).heading])),
  }));
}

const names = value => typeof value === 'string' ? [value] : Object.values(value ?? {});
const markdown = new MarkdownIt();

function knowledgeParagraph(inline) {
  const children = inline.children ?? [];
  return {
    structure: JSON.stringify(children.map(({ type, tag, markup, content }) => [type, tag, markup, content])),
    hrefs: children.filter(token => token.type === 'link_open').map(token => token.attrGet('href')),
  };
}

function sharedKnowledgeParagraphs(content) {
  const start = '<!-- AUTO:START shared-knowledge -->';
  const from = content.indexOf(start);
  const to = content.indexOf('<!-- AUTO:END shared-knowledge -->', from + start.length);
  if (from < 0 || to < 0) return [];
  const tokens = markdown.parse(content.slice(from + start.length, to), {});
  return tokens.flatMap((token, index) => token.type === 'inline' && tokens[index - 1]?.type === 'paragraph_open'
    ? [knowledgeParagraph(token)] : []);
}

function historicalKnowledgePath(paragraphs, notePath, value, id, additionalParagraphs) {
  // Match the complete paragraph and the link's position before using its registered destination.
  const hidden = knowledgeParagraph(markdown.parseInline(value, {})[0]);
  const matchesHidden = row => row.structure === hidden.structure;
  let matches = paragraphs.filter(matchesHidden);
  // A newly included application can supply its visible link when the original has no matching paragraph.
  if (!matches.length && additionalParagraphs) matches = additionalParagraphs().filter(matchesHidden);
  if (matches.length !== 1) return;
  const links = hidden.hrefs.flatMap((href, index) => href === `apa-knowledge:${id}` ? [matches[0].hrefs[index]] : []);
  if (!links.length || new Set(links).size !== 1) return;
  const file = links[0]?.split('#', 1)[0];
  if (!file || /^(?:[a-z][a-z0-9+.-]*:|\/)|[?\\]/i.test(file)) return;
  let decoded;
  try { decoded = decodeURIComponent(file); } catch { return; }
  if (/[\\?#]/.test(decoded)) return;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(notePath), decoded));
  if (/^Wiki\/(methods|concepts)\/[^/]+\.md$/.test(target)) return target;
}

const applicationLabel = (application, language) => {
  const name = typeof application.title === 'string' ? application.title : application.title?.[language];
  return name ? `${name.replace(/[\[\]\r\n]/g, ' ')} · ${language === 'en' ? 'English' : '中文'}` : language === 'en' ? 'Paper application (English)' : '本文中的应用（中文）';
};

function applicationEntries(application, language) {
  const name = applicationLabel(application, language);
  if (!application.sections?.length) return [{ label: name, fragment: '' }];
  return application.sections.map(section => ({
    label: `${name} · ${section.headings[language].replace(/[\[\]\r\n]/g, ' ')}`,
    fragment: `#^rf-${section.id}`,
  }));
}

function renderApplicationLinks(application, target, href) {
  return languages.flatMap(language => applicationEntries(application, language).map(({ label, fragment }) => {
    const destination = application.targets?.[language];
    return destination ? `- [${label}](${href(target, destination)}${fragment})` : '- ' + label;
  }));
}

// Relocation can update visible links without rewriting the historical state.
function priorVisibleTargets(region, target, applications) {
  const tokens = markdown.parse(region, {});
  const names = ['论文应用 / Paper applications', '论文应用增补 / Additional paper applications'];
  const headings = tokens.flatMap((token, index) => token.type === 'heading_open' && token.tag === 'h2'
    && names.includes(tokens[index + 1]?.content) ? [index] : []);
  if (!headings.length) return applications;
  const links = [];
  for (const heading of headings) for (let i = heading + 3; i < tokens.length; i++) {
    if (tokens[i].type === 'heading_open' && ['h1', 'h2'].includes(tokens[i].tag)) break;
    const children = tokens[i].type === 'inline' ? tokens[i].children ?? [] : [];
    for (let j = 0; j < children.length; j++) {
      if (children[j].type !== 'link_open') continue;
      const close = children.findIndex((child, index) => index > j && child.type === 'link_close');
      if (close < 0) continue;
      const label = children.slice(j + 1, close).map(child => child.content).join('');
      const destination = children[j].attrGet('href');
      if (!destination || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(destination) || /[?]/.test(destination)) continue;
      const [file, encodedBlock, extra] = destination.split('#');
      if (!file || extra !== undefined) continue;
      let decoded, block;
      try {
        decoded = decodeURIComponent(file);
        block = encodedBlock === undefined ? undefined : decodeURIComponent(encodedBlock);
      } catch { continue; }
      if (block !== undefined && !/^\^rf-[a-z][a-z0-9-]*$/.test(block)) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(target), decoded));
      if (/^Wiki\/(sources|translations)\/[^/]+\.md$/.test(resolved)) links.push({ label, fragment: block ? '#' + block : '', target: resolved });
      j = close;
    }
  }
  return applications.map(application => {
    const targets = { ...application.targets };
    for (const language of languages) {
      const previous = application.targets?.[language];
      const inferred = applicationEntries(application, language).map(({ label, fragment }) => {
        const matches = links.filter(link => link.label === label && link.fragment === fragment
          && (!previous || path.posix.basename(link.target) === path.posix.basename(previous)));
        const owners = applications.filter(row => (!previous || path.posix.basename(row.targets?.[language] ?? '') === path.posix.basename(previous))
          && applicationEntries(row, language).some(entry => entry.label === label && entry.fragment === fragment));
        return matches.length === 1 && owners.length === 1 ? matches[0].target : undefined;
      });
      if (inferred[0] && inferred.every(path => path === inferred[0])) targets[language] = inferred[0];
    }
    return { ...application, targets };
  });
}

function matchLegacyIdentity({ item, knowledgeRegistry, vaultPath }) {
  const stableKeys = new Set([item.id, item.canonical_key].map(normalized).filter(Boolean));
  const nameKeys = new Set([...names(item.title), ...knowledgeAliases(item.aliases)].map(normalized).filter(Boolean));
  const stableMatches = knowledgeRegistry.filter(row => [row.id, row.canonical_key].some(value => stableKeys.has(normalized(value))));
  const matches = stableMatches.length ? stableMatches : knowledgeRegistry.filter(row => [...names(row.title), ...(row.aliases ?? [])].some(value => nameKeys.has(normalized(value))));
  const paths = [...new Set(matches.map(row => vaultPath(row.canonical_path ?? row.path)))];
  if (paths.length > 1) fail('RF_OBSIDIAN_KNOWLEDGE_AMBIGUOUS');
  if (matches.length && !stableMatches.length) {
    const code = 'RF_OBSIDIAN_KNOWLEDGE_IDENTITY_UNRESOLVED';
    throw Object.assign(new Error(code), { code, path: paths[0] });
  }
  return { matches, paths };
}

export const normalizeKnowledgeName = value => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/[\p{White_Space}\p{P}]/gu, '') : '';
const knowledgeDirectory = item => `Wiki/${item.kind === 'method' ? 'methods' : 'concepts'}/`;
const eligibleRows = (item, registry) => registry.filter(row => (row.canonical_path ?? row.path)?.startsWith(knowledgeDirectory(item)));
const localNames = row => [row.title_zh, typeof row.title === 'string' ? row.title : row.title?.['zh-CN']];
const englishNames = row => [row.title_en, typeof row.title === 'string' && !/\p{Script=Han}/u.test(row.title) ? row.title : row.title?.en];

/** Stronger levels take precedence. A tie at the strongest matched level stays a draft. */
export function matchReadingFirstKnowledgeIdentity({ item, knowledgeRegistry, vaultPath = value => value, legacy = false, knowledgeIdentityProfile }) {
  if (legacy) return matchLegacyIdentity({ item, knowledgeRegistry, vaultPath });
  const crossDirectory = supportsStrictRevision(knowledgeIdentityProfile);
  const rows = crossDirectory ? knowledgeRegistry.filter(row => !row.unavailable
    && /^Wiki\/(methods|concepts)\//u.test(row.canonical_path ?? row.path)) : eligibleRows(item, knowledgeRegistry);
  const exact = value => typeof value === 'string' ? value.normalize('NFC').trim() : '';
  const overlap = (left, right, normalize) => {
    const keys = new Set(left.map(normalize).filter(Boolean));
    return right.some(value => keys.has(normalize(value)));
  };
  const aliases = knowledgeAliases(item.aliases);
  const itemNames = [...names(item.title), ...aliases];
  const stableKeys = [item.id, item.canonical_key];
  const typeOf = row => (row.canonical_path ?? row.path).startsWith(knowledgeDirectory(item));
  const tiers = [
    ['stable', row => item.canonical_key && row.canonical_key
      ? normalized(item.canonical_key) === normalized(row.canonical_key)
      : overlap(stableKeys, [row.id, row.canonical_key], normalized)],
    ['exact', row => overlap(localNames(item), localNames(row), exact)],
    ['normalized', row => overlap(localNames(item), localNames(row), normalizeKnowledgeName)],
    ['english', row => overlap(englishNames(item), englishNames(row), normalizeKnowledgeName)],
    ['alias', row => overlap(itemNames, row.registered_aliases ?? [], normalizeKnowledgeName)
      || overlap([item.canonical_key ?? item.id], row.registered_aliases ?? [], normalized)],
  ];
  for (const [tier, compare] of tiers) {
    const matches = rows.filter(compare);
    const paths = [...new Set(matches.map(row => vaultPath(row.canonical_path ?? row.path)))].sort();
    if (paths.length > 1) return { tier, matches: [], paths: [], ambiguous_paths: paths };
    if (paths.length === 1) {
      if (crossDirectory && tier !== 'stable' && tier !== 'alias') {
        const row = matches[0];
        const distinct = (left, right) => left.some(Boolean) && right.some(Boolean) && !overlap(left, right, normalizeKnowledgeName);
        const conflictingName = distinct(localNames(item), localNames(row)) || distinct(englishNames(item), englishNames(row));
        const signedAlias = overlap(itemNames, row.registered_aliases ?? [], normalizeKnowledgeName);
        // Older chart nodes used either a method or concept slot. Match only the same chart key
        // plus both normalized names; a shared label on a different method remains a comparison.
        const chartKey = value => normalized(value).replace(/^(?:method:|concept:)?chart-/, '');
        const chartAlias = [row.id, row.canonical_key, item.id, item.canonical_key].some(value => /^(?:method:|concept:)?chart-/i.test(value ?? ''))
          && stableKeys.map(chartKey).some(key => key && [row.id, row.canonical_key].map(chartKey).includes(key))
          && overlap(localNames(item), localNames(row), normalizeKnowledgeName)
          && overlap(englishNames(item), englishNames(row), normalizeKnowledgeName);
        if (!signedAlias && (conflictingName || !typeOf(row) && !chartAlias)) {
          return { tier, matches: [], paths: [], candidate_paths: paths, candidate_reason: conflictingName ? 'conflicting-name' : 'cross-directory-name' };
        }
      }
      const duplicates = crossDirectory ? rows.flatMap(row => {
        const destination = vaultPath(row.canonical_path ?? row.path);
        return destination !== paths[0]
          && overlap(localNames(item), localNames(row), normalizeKnowledgeName)
          && overlap(englishNames(item), englishNames(row), normalizeKnowledgeName) ? [destination] : [];
      }) : [];
      return { tier, matches, paths, ...(duplicates.length ? { duplicate_paths: [...new Set(duplicates)].sort() } : {}) };
    }
  }
  const candidates = rows.filter(row => overlap(itemNames, row.aliases ?? [], normalizeKnowledgeName)
    || overlap(aliases, names(row.title), normalizeKnowledgeName));
  return { matches: [], paths: [], candidate_paths: [...new Set(candidates.map(row => vaultPath(row.canonical_path ?? row.path)))].sort() };
}

const definitionsForItem = item => languages.map(language => item.paragraphs?.[language]?.[0]).filter(Boolean);
function definitionIndex(registry, item, indexes, crossDirectory) {
  const key = crossDirectory ? 'all-shared-nodes' : item.kind;
  if (!indexes.has(key)) {
    const rows = (crossDirectory ? registry : eligibleRows(item, registry)).filter(row =>
      /^Wiki\/(methods|concepts)\//u.test(row.path) && !row.unavailable && Array.isArray(row.definitions) && row.definitions.length);
    const search = createLibraryBm25(rows.map(row => ({ id: row.path, content: crossDirectory
      ? [row.title, row.title_en, row.title_zh, ...(row.aliases ?? []), ...row.definitions].filter(Boolean).join(' ')
      : row.definitions.join(' ') })));
    indexes.set(key, search);
  }
  return indexes.get(key);
}

/** Local BM25 over the registered definition paragraphs. Results only suggest comparisons. */
export function draftReadingFirstKnowledgeComparisons({ item, knowledgeRegistry, match, target, indexes = new Map(), knowledgeIdentityProfile }) {
  if (match.paths.length && !match.duplicate_paths?.length) return [];
  const crossDirectory = supportsStrictRevision(knowledgeIdentityProfile);
  const definition = definitionsForItem(item);
  const search = match.paths.length ? [] : definitionIndex(knowledgeRegistry, item, indexes, crossDirectory)
    .search([...(crossDirectory ? names(item.title) : []), ...definition].join(' '), { combineWith: 'OR' });
  const pairs = new Map([
    ...(match.duplicate_paths ?? []).map(path => [path, { reasons: ['duplicate-bilingual-name'] }]),
    ...(match.candidate_paths ?? []).map(path => [path, { reasons: [match.candidate_reason ?? 'display-alias'] }]),
    ...(match.ambiguous_paths ?? []).map(path => [path, { reasons: ['multiple-' + match.tier] }]),
  ]);
  for (const hit of search.filter(row => row.terms.filter(term => [...term].length > 1).length >= 2).slice(0, 3)) {
    const pair = pairs.get(hit.id) ?? { reasons: [] };
    pair.reasons.push('definition-bm25');
    pair.bm25_score = hit.score;
    pairs.set(hit.id, pair);
  }
  const candidates = [...pairs];
  if (crossDirectory) candidates.sort((a, b) => b[1].reasons.some(reason => reason !== 'definition-bm25')
    - a[1].reasons.some(reason => reason !== 'definition-bm25') || (b[1].bm25_score ?? 0) - (a[1].bm25_score ?? 0));
  return candidates.map(([path, pair]) => {
    const row = knowledgeRegistry.find(row => (row.canonical_path ?? row.path) === path);
    return { status: 'draft', knowledge_id: item.id, candidate_path: target, registered_path: path,
      candidate_definition: definition, registered_definition: row?.definitions ?? [],
      ...(row?.content_sha256 ? { registered_sha256: row.content_sha256 } : {}), ...pair };
  });
}

const adjudicationTypes = new Set(['reuse', 'split-reuse', 'separate-application', 'related-independent', 'new', 'unresolved']);
const registeredNodePath = value => typeof value === 'string' && /^Wiki\/(?:methods|concepts)\/[^/\\]+\.md$/u.test(value);
const distinctList = (value, predicate) => Array.isArray(value) && new Set(value).size === value.length && value.every(predicate);

/** The science receipt maps the original proposals to the specific nodes and paper locations handed to Writer. */
export function validateReadingScienceKnowledgeHandoff({ handoff, presentation, catalog }) {
  const knowledge = new Map((presentation.knowledge ?? []).map(item => [item.id, item]));
  if (!knowledge.size && handoff === undefined) return;
  const registered = new Map(catalog.rows.filter(row => !row.unavailable).map(row => [row.path, row]));
  const sections = new Set((presentation.sections ?? []).map(row => row.id));
  const visuals = new Set((presentation.visuals ?? []).map(row => row.id));
  const seen = new Set(), covered = new Set(), errors = [];
  const report = (field, reason) => errors.push({field, reason});
  if (!Array.isArray(handoff)) report('knowledge_handoff', 'required');
  for (const [index, item] of (Array.isArray(handoff) ? handoff : []).entries()) {
    const field = 'knowledge_handoff.' + index;
    if (!text(item?.proposal_id) || seen.has(item.proposal_id)) { report(field + '.proposal_id', 'missing-or-duplicate'); continue; }
    seen.add(item.proposal_id);
    const { disposition, knowledge_ids: ids, compared_paths: compared, target_paths: targets, reason, section_ids, visual_ids } = item;
    if (!adjudicationTypes.has(disposition)) report(field + '.disposition', 'invalid-decision');
    if (!text(reason)) report(field + '.reason', 'required');
    if (!distinctList(section_ids, id => sections.has(id)) || !distinctList(visual_ids, id => visuals.has(id))
      || !section_ids.length && !visual_ids.length) report(field, 'invalid-paper-location');
    if (!distinctList(ids, id => knowledge.has(id))) report(field + '.knowledge_ids', 'invalid-or-duplicate');
    if (!distinctList(compared, path => registered.has(path))) report(field + '.compared_paths', 'unregistered-or-duplicate');
    if (!distinctList(targets, path => Array.isArray(compared) && compared.includes(path) && registered.has(path))) report(field + '.target_paths', 'invalid-target');
    if (![ids, targets].every(Array.isArray)) continue;
    const final = ids.map(id => knowledge.get(id)).filter(Boolean);
    for (const id of ids) covered.add(id);
    const matching = targets.filter(path => final.some(row => row.source_kind === 'method-background'
      && row.canonical_key === registered.get(path)?.canonical_key));
    if (matching.length !== targets.length) report(field + '.target_paths', 'stable-key-not-carried-forward');
    if (disposition === 'reuse' && (targets.length !== 1 || final.length !== 1)
      || disposition === 'split-reuse' && (targets.length < 2 || final.length < targets.length)
      || disposition === 'separate-application' && (targets.length > 1 || !targets.length && final.some(row=>row.source_kind !== 'paper-fact'))
      || ['new', 'related-independent'].includes(disposition) && (targets.length || !final.length || final.some(row=>row.source_kind !== 'method-background'))
      || disposition === 'unresolved' && targets.length) report(field, 'disposition-and-targets-conflict');
    if (disposition === 'related-independent' && !compared?.length) report(field + '.compared_paths', 'comparison-required');
  }
  for (const id of knowledge.keys()) if (!covered.has(id)) report('knowledge_handoff', 'unmapped-knowledge:' + id);
  if (errors.length) fail('SCIENCE_KNOWLEDGE_HANDOFF_INVALID', { errors });
}

/** Decisions are evidence in the review receipt. Changes to content are routed through its material issues. */
export function validateReadingKnowledgeDecisions({ decisions, entries = [], issues = [], registry, reusedPaths } = {}) {
  if (!entries.length && decisions === undefined) return [];
  const errors = [], seen = new Set();
  const report = (field, reason, knowledge_id) => errors.push({ field, reason, ...(knowledge_id ? { knowledge_id } : {}) });
  const expected = new Map(entries.map(row => [row.knowledge_id, row]));
  const registered = registry && new Map(registry.filter(row => !row.unavailable && text(row.content_sha256)).map(row => [row.path, row]));
  const reused = new Set(reusedPaths ?? entries.filter(row => row.mode === 'reused').map(row => row.registered_path));
  if (!Array.isArray(decisions)) report('knowledge_decisions', 'required');
  for (const [index, decision] of (Array.isArray(decisions) ? decisions : []).entries()) {
    const field = 'knowledge_decisions.' + index;
    const id = decision?.knowledge_id;
    const entry = expected.get(id);
    if (!entry || seen.has(id)) { report(field + '.knowledge_id', 'unassigned-or-duplicate', id); continue; }
    seen.add(id);
    const { decision: type, compared_paths: compared, target_paths: targets, reason, affected_locations: locations, issue_id: issueId } = decision;
    if (!adjudicationTypes.has(type)) report(field + '.decision', 'invalid-decision', id);
    if (!text(reason)) report(field + '.reason', 'required', id);
    if (!distinctList(locations, text) || !locations.length) report(field + '.affected_locations', 'required', id);
    if (!distinctList(compared, registeredNodePath)) report(field + '.compared_paths', 'invalid-or-duplicate-path', id);
    if (!distinctList(targets, registeredNodePath)) report(field + '.target_paths', 'invalid-or-duplicate-path', id);
    if (!Array.isArray(compared) || !Array.isArray(targets)) continue;
    const candidates = new Set(entry.candidate_paths ?? []);
    const split = type === 'split-reuse' && entry.mode === 'paper-specific' && targets.every(path => reused.has(path));
    const assigned = new Set([...candidates, ...(entry.mode === 'reused' ? [entry.registered_path] : []), ...(split ? targets : [])]);
    // A directory lookup supplements the assigned comparisons. Its pinned identity must still exist at render time.
    const extra = new Set(), lookups = decision.catalog_comparisons ?? [];
    if (!Array.isArray(lookups)) report(field + '.catalog_comparisons', 'expected-list', id);
    for (const [offset, lookup] of (Array.isArray(lookups) ? lookups : []).entries()) {
      const path = lookup?.path, row = registered?.get(path);
      if (!row?.in_catalog || !compared.includes(path) || extra.has(path) || row.content_sha256 !== lookup.sha256 || !text(lookup.reason)) {
        report(field + '.catalog_comparisons.' + offset, 'invalid-catalog-comparison', id);
      } else extra.add(path);
    }
    for (const [offset, path] of compared.entries()) {
      const row = registered?.get(path);
      if (registered && (!row || path === entry.registered_path && entry.registered_sha256 && entry.registered_sha256 !== row.content_sha256)) {
        report(field + '.compared_paths.' + offset, 'unregistered-or-unavailable', id);
      } else if (!assigned.has(path) && !extra.has(path)) report(field + '.compared_paths.' + offset, 'unassigned-comparison', id);
    }
    if (candidates.size && !compared.some(path => candidates.has(path))) report(field + '.compared_paths', 'assigned-candidate-required', id);
    if (entry.mode === 'reused' && !compared.includes(entry.registered_path)) report(field + '.compared_paths', 'registered-comparison-required', id);
    if (targets.some(path => !compared.includes(path))) report(field + '.target_paths', 'target-not-compared', id);
    if (type === 'reuse' && targets.length !== 1 || type === 'split-reuse' && targets.length < 2
      || type === 'separate-application' && targets.length > 1 || ['related-independent', 'new', 'unresolved'].includes(type) && targets.length) {
      report(field + '.target_paths', 'wrong-target-count', id);
    }
    if ((type === 'related-independent' || type === 'unresolved') && !compared.length) {
      report(field + '.compared_paths', 'comparison-required', id);
    }
    const aligned = split || type === 'reuse' && entry.mode === 'reused' && entry.registered_path === targets[0]
      || type === 'separate-application' && entry.mode === 'paper-specific' && targets.length === 0
      || type === 'separate-application' && entry.mode === 'reused' && entry.registered_path === targets[0]
      || ['related-independent', 'new'].includes(type) && entry.mode === 'created'
      || type === 'unresolved';
    const issueIndex = typeof issueId === 'string' && /^issue-([1-9]\d*)$/u.exec(issueId);
    const issue = issueIndex && issues[Number(issueIndex[1]) - 1];
    const issueMatches = issue?.severity === 'material' && issue.kind === 'knowledge-identity'
      && issue.repair_scope?.knowledge_ids?.includes(id);
    if (!aligned && !issueMatches || issueId !== undefined && !issueMatches) report(field + '.issue_id', 'material-knowledge-identity-issue-required', id);
  }
  for (const id of expected.keys()) if (!seen.has(id)) report('knowledge_decisions', 'missing-decision', id);
  if (errors.length) fail('READING_FIRST_KNOWLEDGE_DECISIONS_INVALID', { errors });
  return decisions ?? [];
}

// A confirmed existing node keeps its committed content; each paper contributes one
// replaceable addition, so a later paper cannot drop earlier text, examples or sources.
function composeKnowledgeAddition(existing, item, paperId, paperTitle) {
  const additions = (existing.paper_additions ?? []).filter(addition => addition.paper_id !== paperId);
  const sources = [...(existing.sources ?? [])];
  for (const source of item.sources ?? []) if (!sources.some(other => sameKnowledgeSource(other, source))) sources.push(source);
  const formulas = [...(existing.formulas ?? [])];
  for (const formula of item.formulas ?? []) if (!formulas.some(other => other.latex === formula.latex)) formulas.push(formula);
  const aliases = [...new Set([...knowledgeAliases(existing.aliases), ...knowledgeAliases(item.aliases)])];
  // Paragraphs a later paper merely restates from the committed text are not repeated.
  const known = Object.fromEntries(languages.map(language => [language, new Set([...(existing.paragraphs?.[language] ?? []),
    ...(existing.sections?.[language] ?? []).flatMap(section => section.paragraphs), ...additions.flatMap(addition => [...(addition.paragraphs?.[language] ?? []),
      ...(addition.sections?.[language] ?? []).flatMap(section => section.paragraphs)])].map(normalized))]));
  const fresh = (values, language) => (values ?? []).filter(value => !known[language].has(normalized(value)));
  const paragraphs = Object.fromEntries(languages.map(language => [language, fresh(item.paragraphs?.[language], language)]));
  const sections = Object.fromEntries(languages.map(language => [language, (item.sections?.[language] ?? [])
    .map(section => ({ heading: section.heading, paragraphs: fresh(section.paragraphs, language) })).filter(section => section.paragraphs.length)]));
  const added = languages.some(language => paragraphs[language].length || sections[language].length);
  return { ...existing, aliases, sources, ...(formulas.length ? { formulas } : {}),
    paper_additions: [...additions, ...(added ? [{ paper_id: paperId, title: paperTitle, paragraphs, sections }] : [])] };
}
function additionSections(addition, language) {
  const name = typeof addition.title === 'string' ? addition.title : addition.title?.[language] ?? addition.paper_id;
  const label = (language === 'en' ? 'Addition from ' : '论文增补：') + name;
  const own = addition.paragraphs?.[language] ?? [];
  return [...(own.length ? [{ heading: label, paragraphs: own }] : []),
    ...(addition.sections?.[language] ?? []).map(section => ({ heading: label + ' · ' + section.heading, paragraphs: section.paragraphs }))];
}

export function resolveSharedKnowledgeSources(item, sourcePaths) {
  if (!item.sources?.length || item.source_kind !== 'method-background') return item;
  const sources = item.sources.map(source => {
    if (source?.url !== undefined) return source;
    const sourcePath = sourcePaths.get(source?.source_id);
    const locator = source?.locator;
    if (!sourcePath || !/\.pdf$/i.test(sourcePath) || locator?.kind !== 'pdf-page'
      || !Number.isSafeInteger(locator.page) || locator.page < 1) fail('RF_OBSIDIAN_KNOWLEDGE_SOURCE_INVALID');
    // Source IDs are scoped to a paper. Shared state must retain the resolved path.
    const name = path.posix.basename(sourcePath, path.posix.extname(sourcePath));
    const title = source.title ?? source.label ?? `${name} · p. ${locator.page} / 第 ${locator.page} 页`;
    return { title, path: sourcePath, page: locator.page };
  });
  return { ...item, sources };
}

function sameKnowledgeSource(left, right) {
  return right.url !== undefined ? left.url === right.url
    : left.url === undefined && left.path === right.path && left.page === right.page;
}

function renderKnowledgeSource(source, target, href) {
  const sourceLabel = source.title ?? source.label ?? source.url;
  const localizedLabels = languages.map(language => sourceLabel?.[language]);
  const label = localizedLabels.every(text) ? localizedLabels.join(' / ') : sourceLabel;
  if (!text(label)) fail('RF_OBSIDIAN_KNOWLEDGE_SOURCE_INVALID');
  let destination;
  if (source.url === undefined && /\.pdf$/i.test(source.path ?? '') && Number.isSafeInteger(source.page) && source.page > 0) {
    destination = href(target, source.path) + '#page=' + source.page;
  } else {
    if (typeof source.url !== 'string' || !/^https?:\/\/[^\s<>]+$/.test(source.url)) fail('RF_OBSIDIAN_KNOWLEDGE_SOURCE_INVALID');
    destination = source.url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  }
  return `- [${label.replace(/[\[\]\r\n]/g, ' ')}](${destination})`;
}

/** File systems reject these characters; a title may legitimately contain them, so the note path is derived separately. */
const FILENAME_UNSAFE = /[\x00-\x1f\x7f<>:"/\\|?*#%\[\]^]/g;

/** Deterministic path-safe form of a knowledge title. Display text keeps the original title. */
export function knowledgeFilename(title) {
  return title.replace(FILENAME_UNSAFE, '–').replace(/[. ]+$/, '');
}

/** One generic identity produces one bilingual candidate; formal registry bytes are never mutated. */
export function renderSharedKnowledge({ item, knowledgeRegistry, paperTargets, paperId, paperTitle, vaultPath, href, resolveReferences = value => value, identityMatch, applicationSections, knowledgeIdentityProfile }) {
  const match = identityMatch ?? matchReadingFirstKnowledgeIdentity({ item, knowledgeRegistry, vaultPath, knowledgeIdentityProfile });
  const { matches, paths } = match;
  const directory = knowledgeDirectory(item);
  const title = item.title['zh-CN'].normalize('NFC');
  const filename = knowledgeFilename(title);
  if (!paths.length && !text(filename)) fail('RF_OBSIDIAN_KNOWLEDGE_INVALID');
  const fallback = `${directory}${filename}.md`;
  const occupies = knowledgeRegistry.some(row => (row.canonical_path ?? row.path)?.normalize('NFC').toLowerCase() === fallback.toLowerCase());
  const suffix = fingerprintV3Json({ id: item.id, canonical_key: item.canonical_key ?? item.id }).slice(-12);
  // A rewritten title always keeps the identity suffix so two titles cannot collide on one path.
  const target = paths[0] ?? (occupies || filename !== title ? `${directory}${filename}--${suffix}.md` : fallback);
  if (!target.startsWith(directory) && !(supportsStrictRevision(knowledgeIdentityProfile) && paths.includes(target)
    && /^Wiki\/(methods|concepts)\//u.test(target))) fail('RF_OBSIDIAN_KNOWLEDGE_INVALID');
  const originals = [...new Set(matches.filter(row => (row.path === target || row.canonical_path === target) && row.content !== undefined).map(row => row.content))];
  if (originals.some(value => typeof value !== 'string') || originals.length > 1) fail('RF_OBSIDIAN_KNOWLEDGE_AMBIGUOUS');
  if (paths.length && !originals.length) fail('RF_OBSIDIAN_KNOWLEDGE_CONTENT_REQUIRED');
  const original = originals[0];
  const region = 'shared-knowledge';
  const start = `<!-- AUTO:START ${region} -->`, end = `<!-- AUTO:END ${region} -->`;
  const from = original?.indexOf(start) ?? -1, to = original?.indexOf(end) ?? -1;
  if ((from < 0) !== (to < 0) || (from >= 0 && (to < from || original.indexOf(start, from + start.length) >= 0 || original.indexOf(end, to + end.length) >= 0))) fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID');
  let prior;
  if (from >= 0) {
    const state = original.slice(from, to).match(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/);
    try { prior = JSON.parse(Buffer.from(state?.[1] ?? '', 'base64').toString('utf8')); } catch { fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID'); }
    if (!prior?.item || !Array.isArray(prior.applications)) fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID');
  }
  const previousApplications = prior ? priorVisibleTargets(original.slice(from, to), target, prior.applications) : [];
  const application = { paper_id: paperId, targets: paperTargets, title: paperTitle, ...(applicationSections ? { sections: applicationSections } : {}) };
  const applications = [...new Map([...previousApplications, application].map(row => [row.paper_id, row])).values()];
  const node = prior ? composeKnowledgeAddition(prior.item, item, paperId, paperTitle) : item;
  const preserveCurrent = from >= 0 && matches.some(row => row.current_content === true);
  let body = ['[中文](#%E4%B8%AD%E6%96%87)', '[English](#English)', ...(node.formulas?.length ? ['[公式 / Formulas](#%E5%85%AC%E5%BC%8F%20/%20Formulas)'] : []), ...(node.sources?.length ? ['[来源 / Sources](#%E6%9D%A5%E6%BA%90%20/%20Sources)'] : [])].join(' · ') + '\n\n';
  for (const language of languages) {
    // When preserving the current note, only the appended sections below need link resolution.
    const paragraphs = values => (preserveCurrent ? values : values.map(value => resolveReferences(value, language, target))).join('\n\n');
    body += `## ${language === 'en' ? 'English' : '中文'}\n\n` + paragraphs(node.paragraphs[language]) + '\n\n';
    const sections = [...(node.sections?.[language] ?? []), ...(node.paper_additions ?? []).flatMap(addition => additionSections(addition, language))];
    if (!Array.isArray(sections)) fail('RF_OBSIDIAN_KNOWLEDGE_INVALID');
    for (const section of sections) {
      if (!text(section.heading) || !Array.isArray(section.paragraphs) || !section.paragraphs.length || section.paragraphs.some(value => !text(value))) fail('RF_OBSIDIAN_KNOWLEDGE_INVALID');
      body += `### ${heading(section.heading)}\n\n${paragraphs(section.paragraphs)}\n\n`;
    }
  }
  if (node.formulas?.length) body += '## 公式 / Formulas\n\n';
  for (const formula of node.formulas ?? []) {
    if (!text(formula.latex) || !languages.every(language => text(formula.description?.[language]))) fail('RF_OBSIDIAN_KNOWLEDGE_INVALID');
    body += `$$\n${formula.latex}\n$$\n\n${formula.description['zh-CN']} / ${formula.description.en}\n\n`;
  }
  if (node.sources?.length) body += '## 来源 / Sources\n\n';
  for (const source of node.sources ?? []) {
    body += `${renderKnowledgeSource(source, target, href)}\n`;
  }
  body += '\n## 论文应用 / Paper applications\n\n' + applications.flatMap(row => renderApplicationLinks(row, target, href)).join('\n') + '\n';
  const state = Buffer.from(JSON.stringify({ item: node, applications })).toString('base64');
  const addition = `${start}\n<!-- KNOWLEDGE_STATE ${state} -->\n${body}${end}\n`;
  let content;
  if (preserveCurrent) {
    // Keep every visible byte from the current node, including edits inside the managed region.
    const oldRegion = original.slice(from, to);
    const newItem = node.paper_additions?.find(row => row.paper_id === paperId);
    let appended = '';
    if (newItem) for (const language of languages) for (const section of additionSections(newItem, language)) {
      appended += `\n### ${heading(section.heading)}\n\n${section.paragraphs.map(value => resolveReferences(value, language, target)).join('\n\n')}\n`;
    }
    for (const formula of node.formulas ?? []) if (!(prior.item.formulas ?? []).some(old => old.latex === formula.latex)) {
      appended += `\n$$\n${formula.latex}\n$$\n\n${formula.description['zh-CN']} / ${formula.description.en}\n`;
    }
    for (const source of node.sources ?? []) if (!(prior.item.sources ?? []).some(old => sameKnowledgeSource(old, source))) {
      appended += `\n${renderKnowledgeSource(source, target, href)}\n`;
    }
    if (!previousApplications.some(row => row.paper_id === paperId)) {
      appended += '\n## 论文应用增补 / Additional paper applications\n\n' + renderApplicationLinks(application, target, href).join('\n') + '\n';
    }
    const updatedRegion = oldRegion.replace(/<!-- KNOWLEDGE_STATE [A-Za-z0-9+/=]+ -->/, `<!-- KNOWLEDGE_STATE ${state} -->`);
    content = original.slice(0, from) + updatedRegion + appended + original.slice(to);
  } else if (original !== undefined) {
    content = from < 0 ? original + (original.endsWith('\n') ? '\n' : '\n\n') + addition : original.slice(0, from) + addition.trimEnd() + original.slice(to + end.length);
  } else {
    const aliases = [...new Set([...names(item.title), ...knowledgeAliases(item.aliases)])];
    const properties = { type: item.kind, pipeline_version: '3.0', status: 'candidate', graph_scope: 'v3-candidate', language: 'multilingual', knowledge_id: item.id, canonical_key: item.canonical_key ?? item.id, aliases, source_kind: item.source_kind };
    content = `---\n${YAML.stringify(properties).trimEnd()}\n---\n# ${heading(item.title['zh-CN'])} / ${heading(item.title.en)}\n\n${addition}`;
  }
  const entry = { id: item.id, languages, path: target, source_kind: item.source_kind, content, bytes: Buffer.from(content) };
  return { note: entry, proposal: paths.length ? { id: item.id, path: target, languages, action: 'proposed-addition', canonical_key: item.canonical_key ?? item.id } : undefined };
}

/** Extract state rather than rendered links; the registry determines creation mode. */
export function extractOwnKnowledge({ content, paperId, item, mode }) {
  let node;
  try {
    const encoded = content.match(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/)?.[1];
    node = JSON.parse(Buffer.from(encoded ?? '', 'base64').toString('utf8')).item;
  } catch { fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID'); }
  if (!node || !['created', 'reused'].includes(mode)) fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID');
  if (mode === 'created' && (node.id !== item.id || (node.paper_additions ?? []).some(row => row.paper_id !== paperId))) fail('RF_OBSIDIAN_KNOWLEDGE_REGION_INVALID');
  const own = mode === 'created' ? node : node.paper_additions?.find(row => row.paper_id === paperId) ?? {};
  const metadata = mode === 'created' ? node : item;
  return {
    mode,
    paragraphs: Object.fromEntries(languages.map(language => [language, structuredClone(own.paragraphs?.[language] ?? [])])),
    sections: Object.fromEntries(languages.map(language => [language, structuredClone(own.sections?.[language] ?? [])])),
    formulas: structuredClone(metadata.formulas ?? []),
    sources: structuredClone(metadata.sources ?? []),
    aliases: structuredClone(knowledgeAliases(metadata.aliases)),
    node: structuredClone(node)
  };
}

function rebaseAliasValues(value) {
  return knowledgeAliases(value).flatMap(alias => {
    if (typeof alias === 'string') return [alias];
    const entries = Object.entries(alias ?? {});
    if (!entries.length || entries.some(([language, label]) => !languages.includes(language) || !text(label))) {
      fail('RF_OBSIDIAN_KNOWLEDGE_ALIASES_INVALID');
    }
    return entries.map(([, label]) => label);
  });
}

/** A rebase may drop paragraphs already in the new base or restore old-base duplicates on a new page. */
export function compareOwnKnowledge({ original, rebased, existing, originalExisting, path }) {
  const missing = [];
  const dropped = [];
  const base = existing?.node ?? existing?.item ?? existing ?? {};
  const node = rebased.node;
  for (const language of languages) {
    const knownParagraphs = value => new Set([...(value.paragraphs?.[language] ?? []),
      ...(value.sections?.[language] ?? []).flatMap(section => section.paragraphs),
      ...(value.paper_additions ?? []).flatMap(addition => [...(addition.paragraphs?.[language] ?? []),
        ...(addition.sections?.[language] ?? []).flatMap(section => section.paragraphs)])].map(normalized));
    const known = knownParagraphs(base), prior = knownParagraphs(originalExisting?.node ?? {});
    const groups = value => [{ heading: null, paragraphs: value.paragraphs?.[language] ?? [] }, ...(value.sections?.[language] ?? [])];
    const before = groups(original), after = groups(rebased);
    for (const group of before) for (const paragraph of group.paragraphs) {
      if (after.some(other => other.heading === group.heading && other.paragraphs.some(value => normalized(value) === normalized(paragraph)))) continue;
      if (known.has(normalized(paragraph))) dropped.push({ language, section: group.heading, paragraph });
      else missing.push({ kind: group.heading === null ? 'paragraph' : 'section', language, section: group.heading, paragraph });
    }
    for (const group of after) for (const paragraph of group.paragraphs) {
      if (!prior.has(normalized(paragraph)) && !before.some(other => other.heading === group.heading && other.paragraphs.some(value => normalized(value) === normalized(paragraph)))) missing.push({ kind: 'unexpected_paragraph', language, section: group.heading, paragraph });
    }
  }
  for (const formula of original.formulas) {
    const found = node.formulas?.find(value => value.latex === formula.latex);
    if (!found || languages.some(language => found.description?.[language] !== formula.description?.[language])) missing.push({ kind: 'formula', latex: formula.latex });
  }
  for (const source of original.sources) {
    if (node.sources?.some(value => sameKnowledgeSource(value, source))) continue;
    missing.push({ kind: 'source', ...(source.url === undefined ? { path: source.path, page: source.page } : { url: source.url }) });
  }
  const retainedAliases = new Set(rebaseAliasValues(node.aliases));
  for (const alias of rebaseAliasValues(original.aliases)) if (!retainedAliases.has(alias)) missing.push({ kind: 'alias', alias });
  if (missing.length) throw Object.assign(new Error('RF_REBASE_OWN_KNOWLEDGE_CHANGED'), { code: 'RF_REBASE_OWN_KNOWLEDGE_CHANGED', details: { path, mode_before: original.mode, mode_after: rebased.mode, missing } });
  return { dropped_paragraphs: dropped };
}
