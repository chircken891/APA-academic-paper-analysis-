export const SOURCE_ONLY_LANGUAGE_HANDOFF = 'source-only-1.0';

const text = value => typeof value === 'string' && Boolean(value.trim());
const identityFields = new Set(['aliases', 'registered_match', 'registered_title', 'registered_identity', 'source_quote', 'original_quote']);
const fail = (code, field) => {
  throw Object.assign(new Error(code), { code, details: { field } });
};

export function sourceOnlyLanguage(binding) {
  return binding?.configured_setup?.language_handoff === SOURCE_ONLY_LANGUAGE_HANDOFF
    ? binding.source_language : undefined;
}

/** Check structured language maps. Language of free prose is an instruction and review obligation. */
export function assertSourceOnlyContent(value, language, code = 'SCIENCE_CONTENT_INVALID') {
  if (!language) return;
  const target = language === 'en' ? 'zh-CN' : 'en';
  const visit = (item, path) => {
    if (item === null || typeof item !== 'object') return;
    if (!Array.isArray(item) && Object.hasOwn(item, target)) fail(code, [...path, target].join('.'));
    for (const [key, child] of Object.entries(item)) {
      if (!identityFields.has(key)) visit(child, [...path, key]);
    }
  };
  visit(value, []);
}

/** Only fields that are displayed in the bilingual presentation belong in the Translation catalogue. */
function presentationFields(presentation, panelKeys) {
  if (!presentation) return [];
  const fields = [];
  const add = (item, key, address, required = false, identity = [address]) => {
    if (required || item?.[key] !== undefined) fields.push({ item, key, address: address + '/' + key, identity: [...identity, key] });
  };
  const rows = (items, kind, callback) => {
    for (const item of items ?? []) callback(item, kind + '/' + item.id);
  };
  add(presentation.bibliography, 'title', 'bibliography', true);
  rows(presentation.modules, 'modules', (row, id) => add(row, 'label', id, true));
  rows(presentation.sections, 'sections', (row, id) => add(row, 'label', id));
  rows(presentation.knowledge, 'knowledge', (row, id) => add(row, 'title', id, true, [id, row.canonical_key ?? null]));
  rows(presentation.visuals, 'visuals', (row, id) => {
    const identity = [id, row.source_id ?? null, row.locator ?? null];
    add(row, 'label', id, true, identity);
    add(row, 'caption', id, true, identity);
    add(row, 'reading_note', id, false, identity);
    for (const [index, chart] of (row.chart_types ?? []).entries()) {
      const panel = panelKeys?.(chart.panel).sort() ?? [];
      const chartIdentity = [...identity, 'chart_types', panel, chart.knowledge_id];
      add(chart, 'label', id + '/chart_types/' + index, true, chartIdentity);
      add(chart, 'panel_label', id + '/chart_types/' + index, false, chartIdentity);
    }
  });
  rows(presentation.map?.steps, 'map/steps', (row, id) => add(row, 'label', id, true));
  rows(presentation.map?.findings, 'map/findings', (row, id) => add(row, 'label', id, true));
  for (const [index, link] of (presentation.map?.step_links ?? []).entries()) {
    add(link, 'label', 'map/step_links/' + index, true, ['map/step_links', link.from_step_id, link.to_step_id]);
  }
  return fields;
}

export function readingPresentationSourceText(presentation, language) {
  const result = {};
  for (const { item, key, address } of presentationFields(presentation)) {
    const value = typeof item?.[key] === 'string' ? item[key] : item?.[key]?.[language];
    if (!text(value) || Object.hasOwn(result, address)) fail('SCIENCE_CONTENT_INVALID', 'presentation.' + address);
    result[address] = value;
  }
  return result;
}

export function readingPresentationFieldIdentities(presentation, panelKeys) {
  return Object.fromEntries(presentationFields(presentation, panelKeys).map(({ address, identity }) => [address, identity]));
}

export function assertPresentationTranslationText(source, translated, { partial = false } = {}) {
  if (!translated || typeof translated !== 'object' || Array.isArray(translated)
    || Object.entries(translated).some(([key, value]) => !Object.hasOwn(source, key) || !text(value))
    || !partial && Object.keys(translated).length !== Object.keys(source).length) {
    fail('READING_FIRST_TRANSLATION_STRUCTURE_INVALID', 'presentation_text');
  }
}

/** Join accepted source strings and the target strings from the Translation receipt. */
export function applyReadingPresentationTranslation(presentation, language, translated, options) {
  const source = readingPresentationSourceText(presentation, language);
  assertPresentationTranslationText(source, translated, options);
  if (!presentation) return presentation;
  const target = language === 'en' ? 'zh-CN' : 'en';
  const result = structuredClone(presentation);
  for (const { item, key, address } of presentationFields(result)) {
    if (Object.hasOwn(translated, address)) item[key] = { [language]: source[address], [target]: translated[address] };
  }
  return result;
}
