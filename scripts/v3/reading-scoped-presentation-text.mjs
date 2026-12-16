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

// Compare individual panel registrations after applying only authorized label edits.
// A display edit keeps the association visible even when the original ID still exists.
export function validateScopedChartLinkDecisions({ value, assignment, panelKeys, language }) {
  const decisions = value.chart_link_decisions;
  const findings = [], reviewed = [];
  const report = (reason, target = {}) => findings.push({reason,...target});
  const targetKey = ({gap_id,visual_id,panel}) => JSON.stringify([gap_id,visual_id,panel]);
  const evidenceKey = ({source_id,locator} = {}) => JSON.stringify([source_id,locator?.kind,locator?.page]);
  const expected = new Map();
  const bindings = new Set((assignment?.existing_knowledge ?? []).map(row=>row.id));
  const panelsFor = row => panelKeys(row.panel).map(key => /^([a-z]) (?:upper|lower)$/u.exec(key)?.[1] ?? key);
  const readPanel = (rows,panel) => rows.filter(row=>panelsFor(row).includes(panel)).map(row=>({
    knowledge_id:row.knowledge_id ?? null,
    label:chartPanelText(row.label?.[language],language,panelsFor(row),panel) ?? row.label?.[language],
    ...(row.panel_label?.[language] ? {panel_label:row.panel_label[language]} : {}),
  }));
  for (const target of assignment?.targets ?? []) {
    const {gap_id,visual_id,panel} = target;
    const visual = assignment.visuals.find(row=>row.visual_id===visual_id);
    const correction = value.visual_corrections?.find(row=>row.visual_id===visual_id);
    const changedLabels = (value.presentation_text_corrections ?? []).filter(row=>row.gap_id===gap_id
      && row.visual_id===visual_id && row.panel===panel && /\/chart_types\/\d+\/label$/u.test(row.address));
    if (!visual || !correction && !changedLabels.length && !target.review_knowledge_link) continue;
    const before = readPanel(visual.chart_types,panel);
    let after = correction ? readPanel(correction.chart_types,panel) : structuredClone(before);
    if (changedLabels.length) {
      const edited = structuredClone(visual.chart_types);
      for (const row of changedLabels) {
        const index = Number(row.address.split('/')[3]), entry = edited[index];
        if (!entry || !panelsFor(entry).includes(panel)) {
          report('label_target_missing',{gap_id,visual_id,panel,address:row.address});
          continue;
        }
        entry.label[language] = entry.label[language].replace(row.before,row.after);
      }
      after = readPanel(edited,panel);
    }
    const registration_changed = JSON.stringify(before) !== JSON.stringify(after);
    if (target.review_knowledge_link || registration_changed) expected.set(targetKey(target),{
      gap_id,visual_id,panel,before,after,registration_changed,
      source_ref:{source_id:visual.source_id,locator:{kind:'pdf-page',page:visual.page}},
    });
  }
  if (decisions !== undefined && !Array.isArray(decisions)) report('expected_array');
  const seen = new Set();
  for (const [index,row] of (Array.isArray(decisions) ? decisions : []).entries()) {
    const key = targetKey(row ?? {}), targets = expected.get(key);
    if (!targets || seen.has(key)) {
      report(seen.has(key) ? 'duplicate_panel' : 'unassigned_or_unchanged_panel',{index,visual_id:row?.visual_id,panel:row?.panel});
      continue;
    }
    seen.add(key);
    const {action,measurement_before,measurement_after,basis,source_ref} = row;
    const answer = value.resolutions.find(item=>item.gap_id===targets.gap_id);
    const {gap_id,visual_id,panel,before,after} = targets;
    const ids = list => [...new Set(list.map(item=>item.knowledge_id).filter(Boolean))].sort();
    const oldIds = ids(before), newIds = ids(after);
    const expectedAction = newIds.length === 0 && oldIds.length ? 'unlink'
      : JSON.stringify(oldIds) === JSON.stringify(newIds) ? 'retain' : 'replace';
    const where = {index,gap_id,visual_id,panel};
    if (action==='unresolved') {
      if (targets.registration_changed || !['unavailable','unreported'].includes(answer?.status)
        || !text(basis) || source_ref && evidenceKey(source_ref)!==evidenceKey(targets.source_ref)) {
        report('unresolved_requires_unchanged_registration_and_missing_evidence',where);
      }
      reviewed.push({...targets,action,basis});
      continue;
    }
    if (action !== expectedAction || newIds.some(id=>!bindings.has(id))) report('knowledge_ids_disagree',{...where,expected_action:expectedAction,old_ids:oldIds,new_ids:newIds});
    if (![measurement_before,measurement_after,basis].every(text)) report('measurement_and_basis_required',where);
    if (answer?.status !== 'recovered' || answer.classification !== 'paper_fact'
      || evidenceKey(source_ref) !== evidenceKey(targets.source_ref)
      || !answer.source_refs?.some(ref=>evidenceKey(ref)===evidenceKey(source_ref))) report('assigned_source_evidence_required',where);
    reviewed.push({...targets,action,measurement_before,measurement_after,basis});
  }
  for (const [key,{gap_id,visual_id,panel}] of expected) if (!seen.has(key)) report('missing_panel_decision',{gap_id,visual_id,panel});
  if (findings.length) {
    const code = 'READING_FIRST_CHART_LINK_DECISION_INVALID';
    throw Object.assign(new Error(code),{code,details:{field:'chart_link_decisions',findings}});
  }
  return reviewed;
}

// References retain the reason a field was selected. Section and figure placements can be shared
// by multiple panels; a reference does not grant a replacement or resolve a scientific issue.
export function resultCorrectionReferences({ presentation, modules = [], views = [], editor, scope, gaps = [], resolutions = [], panelKeys, language }) {
  if (!presentation || !scope?.length) return [];
  const result = [];
  for (const row of scope) {
    const answer = resolutions.find(item => item.gap_id === row.gap_id);
    if (answer?.status !== 'recovered') continue;
    const sectionIds = new Set(answer.target_sections ?? gaps.find(gap => gap.id === row.gap_id)?.target_sections ?? []);
    for (const { visual_id, panel } of row.chart_panels ?? []) {
      const visual = presentation.visuals?.find(item => item.id === visual_id);
      if (!visual) continue;
      const fields = [], add = (owner, address, relation) => fields.push({ owner, address, relation });
      const charts = (visual.chart_types ?? []).map((chart, index) => ({ chart, index }))
        .filter(({ chart }) => panelKeys(chart.panel).includes(panel));
      const knowledge = new Set(charts.map(({ chart }) => chart.knowledge_id));
      for (const { chart, index } of charts) {
        for (const field of ['label', 'panel_label']) if (chart[field]) add('results', ['visuals', visual_id, 'chart_types', index, field], 'registered_panel');
      }
      for (const field of ['caption', 'reading_note']) if (visual[field]) add('results', ['visuals', visual_id, field], 'registered_figure');
      const number = (visual.label?.[language] ?? visual.id).match(/(?:fig(?:ure)?\.?\s*|图\s*)(S?\d+)/iu)?.[1];
      const marker = number && /^[a-z]$/iu.test(panel ?? '') && new RegExp('(?:fig(?:ure)?\\.?\\s*|图\\s*)' + number + '\\s*\\(?'+ panel +'\\)?(?![a-z0-9])', 'iu');
      for (const view of views) {
        const owner = view.language === language ? 'writer' : 'translation';
        for (const section of view.sections ?? []) {
          for (const [index, paragraph] of (section.paragraphs ?? []).entries()) {
            if (marker && marker.test(paragraph)) add(owner, [view.language, 'sections', section.id, 'paragraphs', index], 'explicit_panel_mention');
          }
          if (sectionIds.has(section.id)) add(owner, [view.language, 'sections', section.id], 'resolution_target_section');
        }
        for (const placement of view.placements?.visuals ?? []) {
          if (placement.id === visual_id) add(owner, [view.language, 'placements', 'visuals', visual_id, placement.section_id], 'figure_placement');
        }
      }
      for (const [lang, view] of Object.entries(editor?.languages ?? {})) {
        for (const method of view.methods ?? []) {
          if (method.knowledge_ids?.some(id => knowledge.has(id)) || method.section_ids?.some(id => sectionIds.has(id))) {
            add('reading-editor', [lang, 'methods', method.id], 'method_index_reference');
          }
        }
        const block = view.visuals?.find(item => item.id === visual_id);
        for (const [index, note] of (block?.notes ?? []).entries()) {
          add('reading-editor', [lang, 'visuals', visual_id, 'notes', index], 'figure_reading_note');
          add(lang === language ? 'writer' : 'translation', [lang, 'sections', note.section_id, 'paragraphs', note.paragraph_index], 'reading_note_anchor');
        }
      }
      for (const claim of editor?.argument?.claims ?? []) {
        if (!sectionIds.has(claim.section_id)) continue;
        add('reading-editor', ['argument', 'claims', claim.id], 'section_reference');
        for (const finding of claim.finding_ids ?? []) {
          if (editor.argument.stage_map?.finding_text?.[finding]) add('reading-editor', ['argument', 'stage_map', 'finding_text', finding], 'claim_finding_reference');
        }
      }
      result.push({ gap_id: row.gap_id, visual_id, panel, source_id: visual.source_id, locator: visual.locator,
        module_ids: modules.filter(module => module.section_ids?.some(id => sectionIds.has(id))).map(module => module.id), fields });
    }
  }
  return result;
}
