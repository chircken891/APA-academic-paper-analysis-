const text = value => typeof value === 'string' && Boolean(value.trim());
const repairOwners = new Set(['writer', 'editor', 'renderer', 'science']);
const stableId = value => typeof value === 'string' && /^[\w][\w.-]*$/u.test(value);
const requirementKey = row => JSON.stringify([row.review_receipt_fingerprint, row.issue_id, row.requirement_id]);

export function reviewIssueReferences(review, receiptFingerprint, round, { includeMinor = false, withRequirements = false } = {}) {
  return review.issues.flatMap((issue, index) => (issue.severity === 'material' || includeMinor && issue.severity === 'minor') ? [{
    review_receipt_fingerprint: receiptFingerprint, issue_id: 'issue-' + (index + 1), review_round: round,
    severity: issue.severity, kind: issue.kind, detail: issue.detail, repair_owner: issue.repair_owner,
    evidence_location: issue.evidence_location, completion_condition: issue.completion_condition,
    ...(issue.impact ? {impact:issue.impact} : {}),
    ...(issue.repair_scope ? {repair_scope:issue.repair_scope} : {}),
    ...(issue.scientific_gap ? {scientific_gap_id:issue.scientific_gap.id} : {}),
    ...(withRequirements && issue.affected_languages ? {affected_languages:issue.affected_languages} : {}),
    ...(withRequirements && issue.source_refs ? {source_refs:issue.source_refs} : {}),
    ...(withRequirements && issue.affected_paths ? {affected_paths:issue.affected_paths} : {}),
    ...(withRequirements && issue.severity === 'material' ? {requirements: issueRequirements(issue)} : {}),
  }] : []);
}

const scopeTargets = { section:'section_ids', knowledge:'knowledge_ids', visual:'visual_ids', 'editor-field':'editor_fields' };
const targetKey = ({ kind, id, panel, language }) => [kind + ':' + id, panel, language].filter(Boolean).join('#');

function issueTargets(issue) {
  const scope = issue.repair_scope ?? {};
  return [
    ...Object.entries(scopeTargets).flatMap(([kind, field]) => (scope[field] ?? []).flatMap(id => {
      const panels = kind === 'visual' ? (scope.chart_panels ?? []).filter(row => row.visual_id === id) : [];
      return panels.length ? panels.map(row => ({kind,id,...(row.panel ? {panel:row.panel} : {})})) : [{kind,id}];
    })),
    ...(issue.scientific_gap?.id ? [{kind:'gap',id:issue.scientific_gap.id}] : []),
    ...(issue.affected_paths ?? []).map(id => ({kind:'path',id})),
  ];
}

function issueRequirements(issue) {
  const available = issueTargets(issue);
  if (issue.repair_requirements === undefined) {
    const targets = issue.repair_owner === 'science' ? available.filter(row => row.kind === 'gap' || row.kind === 'visual')
      : issue.repair_owner === 'renderer' ? available.filter(row => row.kind === 'path')
      : available.filter(row => row.kind !== 'gap' && row.kind !== 'path');
    return targets.map((target, index) => ({requirement_id:'requirement-' + (index + 1),
      repair_owner:issue.repair_owner, target, completion_condition:issue.completion_condition}));
  }
  const entries = issue.repair_requirements;
  const invalid = field => {
    const code = 'READING_REVIEW_REPAIR_REQUIREMENT_INVALID';
    throw Object.assign(new Error(code), {code, details:{field}});
  };
  if (!Array.isArray(entries) || !entries.length) invalid('repair_requirements');
  const seen = new Set();
  for (const [index, row] of entries.entries()) {
    const path = 'repair_requirements.' + index;
    if (!stableId(row?.requirement_id) || seen.has(row.requirement_id)) invalid(path + '.requirement_id');
    if (!repairOwners.has(row.repair_owner) || row.repair_owner !== issue.repair_owner && !['writer', 'editor'].includes(row.repair_owner)) invalid(path + '.repair_owner');
    if (!text(row.completion_condition)) invalid(path + '.completion_condition');
    const {target} = row;
    if (!target || Object.keys(target).some(key => !['kind','id','panel','language'].includes(key))
      || !available.some(item => item.kind === target.kind && item.id === target.id && item.panel === target.panel)
      || target.kind === 'editor-field' && row.repair_owner !== 'editor'
      || target.language && (!['en','zh-CN'].includes(target.language) || issue.affected_languages?.length && !issue.affected_languages.includes(target.language))) {
      invalid(path + '.target');
    }
    seen.add(row.requirement_id);
  }
  if (!entries.some(row=>row.repair_owner===issue.repair_owner)) invalid('repair_requirements.repair_owner');
  return entries.map(({requirement_id,repair_owner,target,completion_condition}) => ({requirement_id,repair_owner,target,completion_condition}));
}

export function materialRepairOwners(issue) {
  if (!issue.repair_requirements) return [issue];
  const grouped = Map.groupBy(issueRequirements(issue), row => row.repair_owner);
  if (grouped.size < 2) return [issue];
  return [...grouped].map(([repair_owner,requirements]) => {
    const repair_scope = {status:issue.repair_scope.status};
    for (const [kind,field] of Object.entries(scopeTargets)) {
      repair_scope[field] = [...new Set(requirements.filter(row=>row.target.kind===kind).map(row=>row.target.id))];
    }
    const chart_panels = issue.repair_scope.chart_panels?.filter(row => requirements.some(({target}) =>
      target.kind === 'visual' && row.visual_id === target.id && row.panel === (target.panel ?? null)));
    if (chart_panels?.length) repair_scope.chart_panels = chart_panels;
    const affectedLanguages = [...new Set(requirements.flatMap(({target}) => target.language ? [target.language] : issue.affected_languages ?? ['en','zh-CN']))];
    return {...issue,repair_owner,repair_scope,affected_languages:affectedLanguages,repair_requirements:requirements};
  });
}

export function repairRequirementsForRole(references, { role, language, revisionLanguage, gapIds = [] }) {
  const writer = role === 'english-writer' || role === 'chinese-writer';
  return references.flatMap(ref => (ref.requirements ?? []).flatMap(requirement => {
    const {repair_owner:owner,target} = requirement;
    if (language && (target.language && target.language !== language
      || ref.affected_languages?.length && !ref.affected_languages.includes(language)
        && (writer && language !== revisionLanguage || role === 'translation' && !ref.affected_languages.includes(revisionLanguage)))) return [];
    if (!(writer && owner === 'writer'
      || role === 'translation' && owner === 'writer'
      || role === 'reading-editor' && owner === 'editor'
      || ['results','methods','evidence'].includes(role) && owner === 'science' && gapIds.includes(ref.scientific_gap_id))) return [];
    const evidence_locations = [...new Set([ref.evidence_location, ...(ref.source_refs ?? []).map(row =>
      row.source_id + '#page:' + row.locator.page)].filter(text))];
    const assignedTarget = {...target,...(language ? {language} : {})};
    return [{review_receipt_fingerprint:ref.review_receipt_fingerprint, issue_id:ref.issue_id,
      ...requirement, target:assignedTarget, locator_prefix:targetKey(assignedTarget), evidence_locations}];
  }));
}

export function validateRepairDeclarations({requirements, declarations, changed} = {}) {
  const required = requirements ?? [];
  if (!required.length && declarations === undefined) return;
  function invalid(code, field, requirement) {
    throw Object.assign(new Error(code), {code, details:{field,
      ...(requirement ? {requirement_id:requirement.requirement_id, issue_id:requirement.issue_id,
        target:targetKey(requirement.target), evidence_locations:requirement.evidence_locations} : {})}});
  }
  if (!Array.isArray(declarations)) invalid('READING_REPAIR_DECLARATIONS_REQUIRED','repair_declarations');
  const byKey = new Map(required.map(row => [requirementKey(row),row]));
  for (const [index, declaration] of declarations.entries()) {
    const field = 'repair_declarations.' + index, row = declaration && byKey.get(requirementKey(declaration));
    if (!row) invalid('READING_REPAIR_DECLARATION_SCOPE_INVALID',field);
    if (!['addressed','limited'].includes(declaration.status)) invalid('READING_REPAIR_DECLARATION_SCOPE_INVALID',field + '.status',row);
    const location = targetKey(row.target), matches = value => text(value) && (value === location || value.startsWith(location + '#'));
    for (const name of ['before_location','after_location']) {
      if (!matches(declaration[name])) invalid('READING_REPAIR_DECLARATION_SCOPE_INVALID',field + '.' + name,row);
    }
    if (!row.evidence_locations.includes(declaration.evidence_location)) invalid('READING_REPAIR_DECLARATION_EVIDENCE_INVALID',field + '.evidence_location',row);
    if (declaration.status === 'limited' && !text(declaration.limitation)) invalid('READING_REPAIR_DECLARATION_SCOPE_INVALID',field + '.limitation',row);
    if (declaration.status === 'addressed' && changed && !changed(row.target, row)) invalid('READING_REPAIR_DECLARATION_TARGET_UNCHANGED',field + '.after_location',row);
    byKey.delete(requirementKey(row));
  }
  if (byKey.size) invalid('READING_REPAIR_DECLARATIONS_REQUIRED','repair_declarations',byKey.values().next().value);
}

export function validateVerifierDecisions(review, priorReferences, {withRequirements = false, localTargets} = {}) {
  function invalid(field) {
    const code = 'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED';
    throw Object.assign(new Error(code + ': ' + field), {code, details:{field}});
  }
  const currentIssues = new Map();
  review.issues.forEach((issue, index) => {
    const id = 'issue-' + (index + 1);
    currentIssues.set(id, {issue, index});
    if (!text(issue.evidence_location)) invalid(`issues.${index}.evidence_location`);
    if (issue.severity === 'material') {
      if (!text(issue.completion_condition)) invalid(`issues.${index}.completion_condition`);
      if (withRequirements) {
        const requirements = issueRequirements(issue);
        // Validate new Verifier output before it can be split among repair owners.
        // References to previously accepted reviews keep their recorded requirements.
        if (issue.repair_requirements !== undefined) {
          const missingPanels = (issue.repair_scope?.chart_panels ?? []).filter(({ visual_id, panel }) =>
            panel !== null && !requirements.some(({ target }) =>
              target.kind === 'visual' && target.id === visual_id && target.panel === panel));
          if (missingPanels.length) {
            const code = 'READING_REVIEW_REPAIR_REQUIREMENT_INVALID';
            throw Object.assign(new Error(code), {code,
              details:{field:`issues.${index}.repair_requirements`,missing_panels:missingPanels}});
          }
        }
      }
    } else {
      if (!repairOwners.has(issue.repair_owner)) invalid(`issues.${index}.repair_owner`);
      if (!text(issue.impact)) invalid(`issues.${index}.impact`);
    }
  });
  const references = priorReferences ?? [];
  const reports = review.issue_outcomes === undefined && !references.length ? [] : review.issue_outcomes;
  if (!Array.isArray(reports)) invalid('issue_outcomes');
  const linked = new Set();
  for (const ref of references) {
    const matches = reports.filter(row => row?.issue_id === ref.issue_id
      && row.review_receipt_fingerprint === ref.review_receipt_fingerprint);
    const [row] = matches;
    const field = `issue_outcomes.${ref.issue_id}`;
    if (matches.length !== 1) invalid(field);
    if (!['resolved', 'unresolved'].includes(row.status)) invalid(`${field}.status`);
    for (const key of ['evidence_location', 'finding']) {
      if (!text(row[key])) invalid(`${field}.${key}`);
    }
    if (!Array.isArray(row.issue_ids) || new Set(row.issue_ids).size !== row.issue_ids.length
      || (row.status === 'unresolved') !== Boolean(row.issue_ids.length)) invalid(`${field}.issue_ids`);
    for (const id of row.issue_ids) {
      const current = currentIssues.get(id)?.issue;
      if (!current || ref.severity !== 'minor' && current.severity !== 'material') invalid(`${field}.issue_ids`);
      linked.add(id);
    }
    if (withRequirements && ref.requirements?.length) {
      const components = row.requirement_outcomes;
      if (!Array.isArray(components) || components.length !== ref.requirements.length
        || ref.requirements.some(requirement => components.filter(item => item?.requirement_id === requirement.requirement_id).length !== 1)
        || components.some(item => !['resolved','unresolved'].includes(item.status) || !text(item.finding) || !text(item.evidence_location))
        || (row.status === 'resolved') !== components.every(item => item.status === 'resolved')) invalid(`${field}.requirement_outcomes`);
    }
  }
  if (reports.length !== references.length) invalid('issue_outcomes');
  const newIds = review.new_issue_ids === undefined ? [] : review.new_issue_ids;
  if (!Array.isArray(newIds) || new Set(newIds).size !== newIds.length) invalid('new_issue_ids');
  for (const id of newIds) {
    const entry = currentIssues.get(id);
    if (!entry || linked.has(id)) invalid('new_issue_ids');
    const {issue, index} = entry;
    if (!repairOwners.has(issue.repair_owner)) invalid(`issues.${index}.repair_owner`);
    if (localTargets && issue.severity === 'material') {
      if (!text(issue.change_impact) || !Array.isArray(issue.changed_target_ids) || !issue.changed_target_ids.length
        || new Set(issue.changed_target_ids).size!==issue.changed_target_ids.length
        || !issue.changed_target_ids.every(target => localTargets.includes(target))) invalid(`issues.${index}.changed_target_ids`);
      if (references.some(ref => ref.detail===issue.detail && ref.kind===issue.kind && ref.repair_owner===issue.repair_owner
        && ref.evidence_location===issue.evidence_location)) invalid(`issues.${index}.issue_outcomes`);
    }
  }
  const registered = new Set([...linked, ...newIds]);
  if (references.length && registered.size !== currentIssues.size) {
    invalid('issue_outcomes.issue_ids');
  }
}

export function repairTargetKey(target) { return targetKey(target); }

// Compare stable objects using bounded line alignment. Keep separate hunks
// when changes have disjoint context, and preserve insertions and deletions.
export function reviewTextHunks(before = '', after = '') {
  if (before === after) return [];
  const left = before ? before.split(/\r?\n/u) : [], right = after ? after.split(/\r?\n/u) : [];
  if (left.length * right.length > 1000000) {
    // Very large rendered assets use object-level differences instead.
    return [{before_line:1, after_line:1, before_lines:left.length, after_lines:right.length,
      before:left.slice(0, 3).join('\n'),after:right.slice(0, 3).join('\n'), excerpt_only:true}];
  }
  const stride = right.length + 1, lengths = new Uint32Array((left.length + 1) * stride);
  for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) {
    const index = i * stride + j;
    lengths[index] = left[i] === right[j] ? 1 + lengths[index + stride + 1] : Math.max(lengths[index+stride], lengths[index+1]);
  }
  const edits = [];
  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      i++; j++; continue;
    }
    const from = i, to = j;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) break;
      if (j === right.length || i < left.length && lengths[(i+1)*stride+j] >= lengths[i*stride+j+1]) i++;
      else j++;
    }
    edits.push({before_line:from+1,after_line:to+1,before_lines:i-from,after_lines:j-to,
      before:left.slice(Math.max(0,from-1),i+1).join('\n'),after:right.slice(Math.max(0,to-1),j+1).join('\n')});
  }
  return edits;
}

function blocks(markdown) {
  const sections = new Map();
  const occurrences = new Map();
  let heading = '', lines = [];
  const flush = () => {
    const index = occurrences.get(heading) ?? 0;
    occurrences.set(heading, index + 1);
    const key = heading + '\n' + index;
    sections.set(key, lines.join('\n').trim());
  };
  for (const line of (markdown ?? '').split(/\r?\n/u)) {
    if (/^#{1,6} /u.test(line)) { flush(); heading = line; lines = []; }
    else lines.push(line);
  }
  flush();
  return sections;
}

export function renderedSectionChanges(before, after) {
  const previous = blocks(before), current = blocks(after), changes = [];
  for (const key of new Set([...previous.keys(), ...current.keys()])) {
    const left = previous.get(key) ?? '', right = current.get(key) ?? '';
    if (left === right) continue;
    const oldLines = left.split('\n'), newLines = right.split('\n');
    let start = 0, tail = 0;
    while (start < Math.min(oldLines.length,newLines.length) && oldLines[start] === newLines[start]) start++;
    while (tail < Math.min(oldLines.length,newLines.length) - start && oldLines.at(-1-tail) === newLines.at(-1-tail)) tail++;
    const context = lines => lines.slice(Math.max(0,start-1), lines.length - Math.max(0,tail-1)).join('\n');
    changes.push({heading:key.slice(0,key.lastIndexOf('\n')),before:context(oldLines),after:context(newLines)});
  }
  return changes;
}
