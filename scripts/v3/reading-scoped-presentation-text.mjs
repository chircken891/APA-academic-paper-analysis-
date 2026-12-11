const text = value => typeof value === 'string' && Boolean(value.trim());
const fail = field => {
  const code = 'READING_FIRST_SCOPED_PRESENTATION_TEXT_INVALID';
  throw Object.assign(new Error(code), { code, details: { field } });
};

function summaryPanelText(caption, language, panel) {
  const summary = language === 'en' ? /panel summary compiled from the registered Results figure index/i
    : /面板摘要据已登记的结果图索引汇编/u;
  if (!panel || !text(caption) || !summary.test(caption)) return undefined;
  // Only a separately delimited panel in a registered summary can be amended.
  const entries = [...caption.matchAll(/(?:^|[;；])\s*([a-z])[,，]\s*([^;；]+)(?=[;；])/gu)];
  const matches = entries.filter(match => match[1] === panel);
  return matches.length === 1 ? matches[0][2].trim() : undefined;
}

function chartPanelText(label, language, panels, panel) {
  if (!text(label) || !panels.includes(panel)) return undefined;
  if (panels.length === 1) return label;
  if (!panel || panels.some(value => !value)) return undefined;
  // A shared chart row can retain both the category and its untouched sibling descriptions.
  const descriptions = label.split(language === 'en' ? / and /u : /与/u);
  if (descriptions.length === panels.length && descriptions.every(text)) return descriptions[panels.indexOf(panel)];
  return undefined;
}

export function scopedPresentationTextTargets({ presentation, scope, gaps, language, panelKeys }) {
  if (!language || !scope?.some(row => row.chart_panels?.length)) return [];
  const targets = [];
  for (const { gap_id, chart_panels, source_refs } of scope) {
    const gap = gaps.find(row => row.id === gap_id);
    if (!gap) continue;
    for (const { visual_id, panel } of chart_panels ?? []) {
      const visual = presentation.visuals.find(row => row.id === visual_id);
      const source = source_refs?.find(ref => ref.source_id === visual?.source_id
        && ref.locator.kind === 'pdf-page' && ref.locator.page === visual?.locator?.page);
      if (!source) continue;
      const add = (address, full, before) => {
        if (!text(before) || full.indexOf(before) !== full.lastIndexOf(before)) return;
        targets.push({ gap_id, visual_id, panel, source, address, before });
      };
      const caption = visual.caption?.[language];
      add('visuals/' + visual_id + '/caption', caption, summaryPanelText(caption, language, panel));
      for (const [index, chart] of (visual.chart_types ?? []).entries()) {
        const label = chart.label?.[language];
        add('visuals/' + visual_id + '/chart_types/' + index + '/label', label,
          chartPanelText(label, language, panelKeys(chart.panel), panel));
      }
      for (const finding of presentation.map?.findings ?? []) {
        if (!gap.target_sections.includes(finding.section_id)) continue;
        const label = finding.label?.[language];
        add('map/findings/' + finding.id + '/label', label, label);
      }
    }
  }
  return targets;
}

export function validateScopedPresentationText(value, targets) {
  const updates = value.presentation_text_corrections;
  if (updates === undefined) return;
  if (!targets?.length || !Array.isArray(updates) || !updates.length) fail('presentation_text_corrections');
  const seen = new Set();
  for (const update of updates) {
    const { gap_id, visual_id, panel, address, before, after } = update ?? {};
    const target = targets.find(row => row.gap_id === gap_id && row.visual_id === visual_id && row.panel === panel
      && row.address === address && row.before === before);
    const answer = target && value.resolutions.find(row => row.gap_id === gap_id);
    if (!target || Object.keys(update).length !== 6 || !text(after) || before === after || /[\r\n]/u.test(after)
      || (address.endsWith('/caption') && /[;；]/u.test(after))
      || answer?.status !== 'recovered' || answer.classification !== 'paper_fact'
      || !answer.source_refs?.some(ref => ref.source_id === target.source.source_id
        && ref.locator?.kind === target.source.locator.kind && ref.locator.page === target.source.locator.page)
      || seen.has(address + '\n' + before)
      || (address.includes('/chart_types/') && value.visual_corrections?.some(row => row.visual_id === visual_id))) {
      fail(address ?? 'presentation_text_corrections');
    }
    seen.add(address + '\n' + before);
  }
}

export function applyScopedPresentationText(presentation, updates, language) {
  for (const { visual_id, address, before, after } of updates) {
    const keys = address.split('/');
    const visual = presentation.visuals.find(row => row.id === visual_id);
    const localized = keys[0] === 'map' ? presentation.map.findings.find(row => row.id === keys[2])?.label
      : keys[2] === 'caption' ? visual?.caption : visual?.chart_types[Number(keys[3])]?.label;
    const current = localized?.[language];
    const start = current?.indexOf(before);
    if (start === undefined || start < 0 || start !== current.lastIndexOf(before)) fail(address);
    localized[language] = current.slice(0, start) + after + current.slice(start + before.length);
  }
}
