import { fingerprintV3Json } from './semantic-package-validator.mjs';
import { METHODS_READING_EDITOR_PROFILE } from './reading-first-editor-contract.mjs';

const fail = (code, fields) => { throw Object.assign(new Error(code), {code, ...(fields ? {details:{fields}} : {})}); };
const reject = (...fields) => fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED', fields);
const keys = ['section_ids','knowledge_ids','visual_ids','editor_fields'];

export function repairScopeCatalog(views, presentation) {
  const catalogs = {
    section_ids:new Set(views.flatMap(view => view.sections.map(section => section.id))),
    knowledge_ids:new Set((presentation?.knowledge ?? []).map(item => item.id)),
    visual_ids:new Set((presentation?.visuals ?? []).map(item => item.id)),
    editor_fields:new Set(['map']),
  };
  return catalogs;
}
export function validateRepairScopes(review, views, presentation, {strictRequirements = false} = {}) {
  const catalogs=repairScopeCatalog(views,presentation);
  for (const issue of review.issues.filter(issue => issue.severity === 'material')) {
    const scope=issue.repair_scope;
    if (!scope || Object.keys(scope).some(key=>!['status', ...keys, 'chart_panels'].includes(key))
      || !['located','unresolved'].includes(scope.status)
      || keys.some(key => !Array.isArray(scope[key]) || new Set(scope[key]).size !== scope[key].length || scope[key].some(id => typeof id !== 'string' || !catalogs[key].has(id)))) fail('READING_FIRST_REPAIR_SCOPE_INVALID');
    if (Object.hasOwn(scope, 'chart_panels')) {
      const rows = scope.chart_panels;
      if (!Array.isArray(rows) || !rows.length || rows.some(row => !row || Object.keys(row).sort().join() !== 'panel,visual_id'
        || !scope.visual_ids.includes(row.visual_id) || row.panel !== null && !/^[a-z]$/i.test(row.panel ?? ''))
        || new Set(rows.map(row => JSON.stringify([row.visual_id, row.panel?.toLowerCase() ?? null]))).size !== rows.length) {
        fail('READING_FIRST_REPAIR_SCOPE_INVALID');
      }
    }
    if (scope.status === 'unresolved') fail('READING_FIRST_REPAIR_SCOPE_UNRESOLVED');
    const rendererPaths = strictRequirements && issue.repair_owner==='renderer' && issue.affected_paths?.length;
    if (!keys.some(key => scope[key].length) && !rendererPaths) fail('READING_FIRST_REPAIR_SCOPE_INVALID');
  }
}

// An accepted readout issue can locate a staged step more precisely than the whole-map field.
export function reviewedMapStepTextIds(issue, editor) {
  const steps = editor?.argument?.stage_map?.step_text;
  if (editor?.schema_version !== METHODS_READING_EDITOR_PROFILE || !steps
    || issue.severity !== 'material' || issue.kind !== 'unsupported-readout' || issue.repair_owner !== 'writer'
    || issue.repair_scope?.status !== 'located' || !issue.repair_scope.section_ids.length
    || issue.repair_scope.editor_fields.includes('map') || typeof issue.detail !== 'string') return [];
  const cited = [...issue.detail.matchAll(/\bresearch-map step (S\d+)\b/giu)].map(([, id]) => id.toUpperCase());
  return [...new Set(cited)].filter(id => Object.hasOwn(steps, id));
}

function maskReviewedArgumentText(left,right,issues,presentation) {
  const reviewed=issues.filter(issue=>['writer','science'].includes(issue.repair_owner));
  if (!reviewed.length || !left.argument || !right.argument) return;
  const languagesFor = sections => [...new Set(reviewed.filter(issue =>
    sections.some(id=>issue.repair_scope.section_ids.includes(id))).flatMap(issue =>
      issue.affected_languages?.length ? issue.affected_languages : ['en','zh-CN']))];
  const mask=(before,after,key,sections)=>{
    const original=before?.[key], revised=after?.[key];
    if (!original || !revised || typeof original!=='object' || typeof revised!=='object') return;
    for (const language of languagesFor(sections)) {
      if (Object.hasOwn(original,language) && Object.hasOwn(revised,language)) revised[language]=original[language];
    }
  };
  for (const field of ['question','conclusion']) {
    const before=left.argument[field], after=right.argument[field];
    if (after?.section_id===before?.section_id) mask(before,after,'text',[before?.section_id]);
  }
  const findings=presentation?.map?.findings ?? [];
  if (Array.isArray(right.argument.claims)) for (const claim of left.argument.claims ?? []) {
    const revisedClaim=right.argument.claims.find(item=>item?.id===claim.id);
    const sections=[claim.section_id,...findings.filter(item=>claim.finding_ids?.includes(item.id)).map(item=>item.section_id)];
    for (const key of ['title','evidence','limit']) mask(claim,revisedClaim,key,sections);
  }
  const before=left.argument.stage_map, after=right.argument.stage_map;
  for (const step of presentation?.map?.steps ?? []) mask(before?.step_text,after?.step_text,step.id,[step.section_id]);
  for (const finding of findings) mask(before?.finding_text,after?.finding_text,finding.id,[finding.section_id]);
}

function changedFields(before,after,root='') {
  const fields=[];
  const compare=(a,b,path)=>{
    if (a===b || fields.length>=32) return;
    if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) {
      fields.push(path);
    } else if (Array.isArray(a)) {
      if (a.length!==b.length) { fields.push(path); return; }
      a.forEach((item,index)=>compare(item,b[index],path+'['+(item?.id ?? item?.section_id ?? index)+']'));
    } else {
      for (const key of new Set([...Object.keys(a),...Object.keys(b)])) compare(a[key],b[key],path ? path+'.'+key : key);
    }
  };
  compare(before,after,root);
  return fields;
}

export function assertWriterRepairScope(base, revised, { issues, knowledge_ids = [], enrichment_gap_ids = [], gap_aliases = [] }) {
  const scopes = issues.filter(issue => issue.severity === 'material'
    && issue.repair_scope?.status === 'located'
    && (!issue.affected_languages?.length || issue.affected_languages.includes(base.language)))
    .map(issue => issue.repair_scope);
  const sectionIds = new Set(scopes.flatMap(scope => scope.section_ids));
  const visualIds = new Set(scopes.flatMap(scope => scope.visual_ids));
  const knowledgeIds = new Set([...scopes.flatMap(scope => scope.knowledge_ids), ...knowledge_ids]);
  const outside = [], changes = [];
  const compare = (before, after, path, allowed = false) => {
    const fields = changedFields(before, after, path);
    changes.push(...fields);
    if (!allowed) outside.push(...fields);
  };
  const compareRows = (before, after, path, visit, allowNew = () => false) => {
    const left = before ?? [], right = after ?? [];
    if (!Array.isArray(left) || !Array.isArray(right)) return compare(before, after, path);
    const original = new Map(left.map(row => [row?.id, row]));
    const updated = new Map(right.map(row => [row?.id, row]));
    if (updated.size !== right.length) outside.push(path);
    const retained = right.filter(row => original.has(row?.id)).map(row => row?.id);
    const originalOrder = left.filter(row => updated.has(row?.id)).map(row => row?.id);
    if (retained.some((id, index) => id !== originalOrder[index])) outside.push(path);
    for (const id of new Set([...original.keys(), ...updated.keys()])) {
      const oldRow = original.get(id), newRow = updated.get(id), field = path + '[' + id + ']';
      if (oldRow && newRow) visit(oldRow, newRow, field);
      else compare(oldRow, newRow, field, !oldRow && allowNew(id));
    }
  };
  compareRows(base.sections, revised.sections, 'sections', (before, after, field) => {
    const { heading, paragraphs, ...identity } = before;
    const { heading: nextHeading, paragraphs: nextParagraphs, ...nextIdentity } = after;
    compare(identity, nextIdentity, field);
    compare(heading, nextHeading, field + '.heading', sectionIds.has(before.id));
    compare(paragraphs, nextParagraphs, field + '.paragraphs', sectionIds.has(before.id));
  });
  compareRows(base.knowledge_content, revised.knowledge_content, 'knowledge_content', (before, after, field) => {
    const { application_section_ids: placements, ...content } = before;
    const { application_section_ids: nextPlacements, ...nextContent } = after;
    compare(content, nextContent, field, knowledgeIds.has(before.id));
    compare(placements, nextPlacements, field + '.application_section_ids', knowledgeIds.has(before.id)
      && [placements, nextPlacements].every(value => value === undefined || Array.isArray(value))
      && fingerprintV3Json((placements ?? []).filter(id => !sectionIds.has(id)))
        === fingerprintV3Json((nextPlacements ?? []).filter(id => !sectionIds.has(id))));
  }, id => {
    const applications = revised.knowledge_content.find(row => row?.id === id)?.application_section_ids ?? [];
    return knowledge_ids.includes(id) && Array.isArray(applications) && applications.every(section => sectionIds.has(section));
  });
  for (const [kind, ids] of [['visuals', visualIds], ['knowledge', knowledgeIds]]) {
    const before = base.placements?.[kind] ?? [], after = revised.placements?.[kind] ?? [];
    const absolute = 'placements.' + kind;
    if (!Array.isArray(before) || !Array.isArray(after)) { compare(before, after, absolute); continue; }
    const inScope = row => ids.has(row?.id) && sectionIds.has(row?.section_id);
    for (const id of new Set([...before, ...after].map(row => row?.id))) {
      const left = before.filter(row => row?.id === id), right = after.filter(row => row?.id === id);
      const field = absolute + '[' + id + ']';
      compare(left, right, field, true);
      const protectedRows = list => list.filter(row => !inScope(row));
      if (fingerprintV3Json(protectedRows(left)) !== fingerprintV3Json(protectedRows(right))) outside.push(field);
    }
    const protectedOrder = list => list.filter(row => !inScope(row));
    if (!outside.some(field=>field.startsWith(absolute)) && fingerprintV3Json(protectedOrder(before)) !== fingerprintV3Json(protectedOrder(after))) outside.push(absolute);
  }
  const metadata = ({ sections, knowledge_content, placements, enrichment_consumption, ...rest }) => ({
    ...rest, placement_fields: Object.fromEntries(Object.entries(placements ?? {}).filter(([key]) => !['visuals', 'knowledge'].includes(key))),
  });
  compare(metadata(base), metadata(revised), '');
  const permittedGaps = new Set([...enrichment_gap_ids, ...issues.filter(issue => issue.repair_scope?.status === 'located'
    && issue.severity === 'material').map(issue => issue.scientific_gap?.id).filter(Boolean)]);
  for (const { alias, canonical } of gap_aliases) if (permittedGaps.has(alias)) permittedGaps.add(canonical);
  const indexedConsumption = value => Array.isArray(value.enrichment_consumption)
    ? value.enrichment_consumption.map(row => ({ id: row?.gap_id, ...row })) : value.enrichment_consumption;
  const locatedHeading = (view, heading) => view.sections.some(section => sectionIds.has(section.id) && section.heading === heading);
  compareRows(indexedConsumption(base), indexedConsumption(revised), 'enrichment_consumption', (before, after, field) => {
    compare(before, after, field, locatedHeading(base, before.section_heading) && locatedHeading(revised, after.section_heading));
  }, id => permittedGaps.has(id) && locatedHeading(revised, revised.enrichment_consumption.find(row => row.gap_id === id)?.section_heading));
  if (outside.length) reject(...new Set(outside));
  return [...new Set(changes)];
}

function maskLocalizedFields(before, after, language) {
  if (!before || !after || typeof before!=='object' || typeof after!=='object') return;
  if (Array.isArray(before) || Array.isArray(after)) {
    if (Array.isArray(before) && Array.isArray(after) && before.length===after.length) {
      before.forEach((item,index)=>maskLocalizedFields(item,after[index],language));
    }
    return;
  }
  for (const [key,value] of Object.entries(before)) {
    if (key===language && typeof value==='string' && typeof after[key]==='string' && after[key].trim()) after[key]=value;
    else maskLocalizedFields(value,after[key],language);
  }
}

export function assertEditorRepairScope(base, revised, review, presentation, {strictRequirements = false} = {}) {
  const methodsFirst = base.schema_version === METHODS_READING_EDITOR_PROFILE;
  const catalogue = presentation?.knowledge ?? [];
  const methods = new Set(catalogue.filter(row => row.type === 'method' || row.kind === 'method').map(row => row.id));
  const sharedNodes = new Set(catalogue.filter(row => row.source_kind !== 'paper-fact'
    && ['method', 'concept'].includes(row.kind ?? row.type)).map(row => row.id));
  const inventoryLinks = { en: new Map(), 'zh-CN': new Map() };
  const links = row => [...new Set([...(row.knowledge_id===undefined ? [] : [row.knowledge_id]),...(row.knowledge_ids ?? [])])].sort();
  const materialIssues=review.issues.filter(issue=>issue.severity==='material');
  const issuesForLanguage = language => !strictRequirements ? materialIssues : materialIssues.flatMap(issue=>{
    if (issue.affected_languages?.length && !issue.affected_languages.includes(language)) return [];
    if (issue.repair_owner !== 'editor' || !issue.repair_requirements?.length) return [issue];
    const targets = issue.repair_requirements.filter(row=>row.repair_owner==='editor' && row.target.language===language);
    const selected = {status:issue.repair_scope.status};
    for (const [key,kind] of [['section_ids','section'],['visual_ids','visual'],['knowledge_ids','knowledge'],['editor_fields','editor-field']]) {
      selected[key] = targets.filter(row=>row.target.kind===kind).map(row=>row.target.id);
    }
    return [{...issue,repair_scope:selected}];
  });
  const hasScopedLinks = (linked, candidates) => linked.every(id => sharedNodes.has(id)
    && candidates.some(scope => scope.knowledge_ids.includes(id)));
  const left=structuredClone(base), right=structuredClone(revised);
  delete left.views_fingerprint; delete right.views_fingerprint;
  const mapLanguages=['en','zh-CN'].filter(language=>issuesForLanguage(language).some(issue=>issue.repair_scope.editor_fields.includes('map')));
  if (mapLanguages.length===2) {
    const fields = ['reading-editor-1.4', 'reading-editor-1.5'].includes(base.schema_version) ? ['argument', 'primary_finding_ids'] : ['map'];
    for (const field of fields) {
      delete left[field];
      delete right[field];
    }
  } else {
    if (methodsFirst) maskReviewedArgumentText(left,right,materialIssues,presentation);
    if (mapLanguages.length===1) {
      maskLocalizedFields(left.argument,right.argument,mapLanguages[0]);
      maskLocalizedFields(left.map,right.map,mapLanguages[0]);
    }
    const prior = left.argument?.stage_map?.step_text, revisedText = right.argument?.stage_map?.step_text;
    for (const issue of materialIssues) for (const id of reviewedMapStepTextIds(issue, left)) {
      for (const language of issue.affected_languages ?? []) {
        if (!['en', 'zh-CN'].includes(language) || !Object.hasOwn(prior[id], language)) continue;
        const text = revisedText?.[id]?.[language];
        if (typeof text !== 'string' || !text.trim()) reject(`argument.stage_map.step_text.${id}.${language}`);
        revisedText[id][language] = prior[id][language];
      }
    }
  }
  for (const language of ['en','zh-CN']) {
    const editionIssues = issuesForLanguage(language);
    const scopes=editionIssues.map(issue=>issue.repair_scope);
    const ids=key=>new Set(scopes.flatMap(scope=>scope[key]));
    const sections=ids('section_ids'), knowledge=ids('knowledge_ids'), visuals=ids('visual_ids');
    const inventoryScopes=editionIssues
      .filter(issue=>issue.kind==='method-inventory' && issue.repair_owner==='editor' && issue.repair_scope.status==='located')
      .map(issue=>issue.repair_scope);
    const scopesForEntry = item => {
      const references = item.section_ids ?? [];
      return inventoryScopes.filter(scope=>references.length && references.every(id=>scope.section_ids.includes(id)));
    };
    const inScope=(item, kind) => kind==='sections' ? sections.has(item.section_id)
      : kind==='visuals' ? visuals.has(item.id) || (item.notes ?? []).some(note=>sections.has(note.section_id))
      : (item.section_ids ?? []).some(id=>sections.has(id)) || knowledge.has(item.knowledge_id) || (item.knowledge_ids ?? []).some(id=>knowledge.has(id));
    for (const kind of ['overview','sections','methods','visuals']) {
      const listPath=`languages.${language}.${kind}`;
      const before=left.languages?.[language]?.[kind];
      let after=right.languages?.[language]?.[kind];
      if (before === undefined && after === undefined) continue;
      if (!Array.isArray(before) || !Array.isArray(after)) reject(listPath);
      if (kind==='visuals') {
        const existing=new Set(before.map(item=>item.id));
        if (new Set(after.map(item=>item.id)).size!==after.length) reject(listPath);
        for (const item of after.filter(item=>!existing.has(item.id))) {
          const itemPath=`${listPath}[${item.id}]`;
          if (!visuals.has(item.id)) reject(itemPath);
          if ((item.notes ?? []).some(note=>!sections.has(note.section_id))) reject(`${itemPath}.notes`);
        }
        // Only approved new visuals are removed from the comparison. Existing rows
        // still pass the same identity, order and outside-content checks below.
        after=right.languages[language][kind]=after.filter(item=>existing.has(item.id));
      }
      if (kind==='methods') {
        const existing=new Set(before.map(item=>item.id));
        if (new Set(after.map(item=>item.id)).size!==after.length) reject(listPath);
        for (const item of after.filter(item=>!existing.has(item.id))) {
          const itemPath=`${listPath}[${item.id}]`;
          const entryScopes = scopesForEntry(item);
          if (!entryScopes.length) reject(itemPath);
          const linked = links(item);
          if (linked.length) {
            // An inventory-only issue could already insert a linked method with a section-only scope.
            const sectionOnlyMethod = linked.every(id => methods.has(id))
              && (!methodsFirst || (entryScopes.some(scope => !scope.knowledge_ids.length)
                && linked.every(id => sharedNodes.has(id) && !knowledge.has(id))));
            if (!sectionOnlyMethod && !(methodsFirst && hasScopedLinks(linked, entryScopes))) {
              reject(...['knowledge_id','knowledge_ids'].filter(key=>item[key]!==undefined).map(key=>`${itemPath}.${key}`));
            }
            inventoryLinks[language].set(item.id, linked);
          }
        }
        // Existing entries still go through the checks for identity, order and out-of-scope edits.
        after=right.languages[language][kind]=after.filter(item=>existing.has(item.id));
      }
      if (before.length!==after.length) reject(listPath);
      for (let i=0;i<before.length;i++) {
        const a=before[i], b=after[i], identity=kind==='sections'?'section_id':kind==='methods'||kind==='visuals'?'id':null;
        if (identity && a[identity]!==b[identity]) reject(listPath);
        if (!inScope(a,kind)) continue;
        const itemPath=`${listPath}[${identity ? a[identity] : i}]`;
        for (const key of ['section_ids','knowledge_id']) if (JSON.stringify(a[key])!==JSON.stringify(b[key])) reject(`${itemPath}.${key}`);
        if (JSON.stringify(a.knowledge_ids) !== JSON.stringify(b.knowledge_ids)) {
          if (kind !== 'methods' || !methodsFirst || !Array.isArray(b.knowledge_ids)) reject(`${itemPath}.knowledge_ids`);
          const originalLinks = a.knowledge_ids ?? [];
          const added = b.knowledge_ids.filter(id => !originalLinks.includes(id));
          const retained = b.knowledge_ids.filter(id => originalLinks.includes(id));
          if (!added.length || new Set(added).size !== added.length
            || JSON.stringify(retained) !== JSON.stringify(originalLinks)
            || !hasScopedLinks(added, scopesForEntry(a))) reject(`${itemPath}.knowledge_ids`);
          inventoryLinks[language].set(a.id, links(b));
        }
        if (kind==='visuals') {
          const outside=rows=>(rows ?? []).filter(row=>!sections.has(row.section_id));
          if (JSON.stringify(outside(a.notes))!==JSON.stringify(outside(b.notes))) reject(`${itemPath}.notes`);
        }
        before[i]=null; after[i]=null;
      }
    }
  }
  const linkedIds=new Set([...inventoryLinks.en.keys(),...inventoryLinks['zh-CN'].keys()]);
  for (const id of linkedIds) {
    if (JSON.stringify(inventoryLinks.en.get(id))!==JSON.stringify(inventoryLinks['zh-CN'].get(id))) {
      reject(`languages.en.methods[${id}].knowledge_ids`, `languages.zh-CN.methods[${id}].knowledge_ids`);
    }
  }
  if (fingerprintV3Json(left)!==fingerprintV3Json(right)) reject(...changedFields(left,right));
}
