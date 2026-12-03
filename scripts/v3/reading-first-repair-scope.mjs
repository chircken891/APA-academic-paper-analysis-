import { fingerprintV3Json } from './semantic-package-validator.mjs';
import { METHODS_READING_EDITOR_PROFILE } from './reading-first-editor-contract.mjs';

const fail = code => { throw Object.assign(new Error(code), {code}); };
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
export function validateRepairScopes(review, views, presentation) {
  const catalogs=repairScopeCatalog(views,presentation);
  for (const issue of review.issues.filter(issue => issue.severity === 'material')) {
    const scope=issue.repair_scope;
    if (!scope || Object.keys(scope).sort().join() !== ['status',...keys].sort().join()
      || !['located','unresolved'].includes(scope.status)
      || keys.some(key => !Array.isArray(scope[key]) || new Set(scope[key]).size !== scope[key].length || scope[key].some(id => typeof id !== 'string' || !catalogs[key].has(id)))) fail('READING_FIRST_REPAIR_SCOPE_INVALID');
    if (scope.status === 'unresolved') fail('READING_FIRST_REPAIR_SCOPE_UNRESOLVED');
    if (!keys.some(key => scope[key].length)) fail('READING_FIRST_REPAIR_SCOPE_INVALID');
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

export function assertEditorRepairScope(base, revised, review, presentation) {
  const methodsFirst = base.schema_version === METHODS_READING_EDITOR_PROFILE;
  const catalogue = presentation?.knowledge ?? [];
  const methods = new Set(catalogue.filter(row => row.type === 'method' || row.kind === 'method').map(row => row.id));
  const sharedNodes = new Set(catalogue.filter(row => row.source_kind !== 'paper-fact'
    && ['method', 'concept'].includes(row.kind ?? row.type)).map(row => row.id));
  const inventoryLinks = { en: new Map(), 'zh-CN': new Map() };
  const links = row => [...new Set([...(row.knowledge_id===undefined ? [] : [row.knowledge_id]),...(row.knowledge_ids ?? [])])].sort();
  const materialIssues=review.issues.filter(issue=>issue.severity==='material');
  const scopes=materialIssues.map(issue=>issue.repair_scope);
  const inventoryScopes=materialIssues
    .filter(issue=>issue.kind==='method-inventory' && issue.repair_owner==='editor' && issue.repair_scope.status==='located')
    .map(issue=>issue.repair_scope);
  const ids=key=>new Set(scopes.flatMap(scope=>scope[key]));
  const sections=ids('section_ids'), knowledge=ids('knowledge_ids'), visuals=ids('visual_ids');
  const scopesForEntry = item => {
    const references = item.section_ids ?? [];
    return inventoryScopes.filter(scope => references.length && references.every(id => scope.section_ids.includes(id)));
  };
  const hasScopedLinks = (linked, candidates) => linked.every(id => sharedNodes.has(id)
    && candidates.some(scope => scope.knowledge_ids.includes(id)));
  const inScope=(item, kind) => kind==='sections' ? sections.has(item.section_id)
    : kind==='visuals' ? visuals.has(item.id) || (item.notes ?? []).some(note=>sections.has(note.section_id))
    : (item.section_ids ?? []).some(id=>sections.has(id)) || knowledge.has(item.knowledge_id) || (item.knowledge_ids ?? []).some(id=>knowledge.has(id));
  const left=structuredClone(base), right=structuredClone(revised);
  delete left.views_fingerprint; delete right.views_fingerprint;
  if (ids('editor_fields').has('map')) {
    const fields = ['reading-editor-1.4', 'reading-editor-1.5'].includes(base.schema_version) ? ['argument', 'primary_finding_ids'] : ['map'];
    for (const field of fields) {
      delete left[field];
      delete right[field];
    }
  } else {
    const prior = left.argument?.stage_map?.step_text, revisedText = right.argument?.stage_map?.step_text;
    for (const issue of materialIssues) for (const id of reviewedMapStepTextIds(issue, left)) {
      for (const language of issue.affected_languages ?? []) {
        if (!['en', 'zh-CN'].includes(language) || !Object.hasOwn(prior[id], language)) continue;
        const text = revisedText?.[id]?.[language];
        if (typeof text !== 'string' || !text.trim()) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
        revisedText[id][language] = prior[id][language];
      }
    }
  }
  for (const language of ['en','zh-CN']) for (const kind of ['overview','sections','methods','visuals']) {
    const before=left.languages?.[language]?.[kind];
    let after=right.languages?.[language]?.[kind];
    if (before === undefined && after === undefined) continue;
    if (!Array.isArray(before) || !Array.isArray(after)) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
    if (kind==='visuals') {
      const existing=new Set(before.map(item=>item.id));
      if (new Set(after.map(item=>item.id)).size!==after.length) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      for (const item of after.filter(item=>!existing.has(item.id))) {
        if (!visuals.has(item.id) || (item.notes ?? []).some(note=>!sections.has(note.section_id))) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      }
      // Only approved new visuals are removed from the comparison. Existing rows
      // still pass the same identity, order and outside-content checks below.
      after=right.languages[language][kind]=after.filter(item=>existing.has(item.id));
    }
    if (kind==='methods') {
      const existing=new Set(before.map(item=>item.id));
      if (new Set(after.map(item=>item.id)).size!==after.length) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      for (const item of after.filter(item=>!existing.has(item.id))) {
        const entryScopes = scopesForEntry(item);
        if (!entryScopes.length) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
        const linked = links(item);
        if (linked.length) {
          // An inventory-only issue could already insert a linked method with a section-only scope.
          const sectionOnlyMethod = linked.every(id => methods.has(id))
            && (!methodsFirst || (entryScopes.some(scope => !scope.knowledge_ids.length)
              && linked.every(id => sharedNodes.has(id) && !knowledge.has(id))));
          if (!sectionOnlyMethod && !(methodsFirst && hasScopedLinks(linked, entryScopes))) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
          inventoryLinks[language].set(item.id, linked);
        }
      }
      // Existing entries still go through the checks for identity, order and out-of-scope edits.
      after=right.languages[language][kind]=after.filter(item=>existing.has(item.id));
    }
    if (before.length!==after.length) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
    for (let i=0;i<before.length;i++) {
      const a=before[i], b=after[i], identity=kind==='sections'?'section_id':kind==='methods'||kind==='visuals'?'id':null;
      if (identity && a[identity]!==b[identity]) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      if (!inScope(a,kind)) continue;
      for (const key of ['section_ids','knowledge_id']) if (JSON.stringify(a[key])!==JSON.stringify(b[key])) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      if (JSON.stringify(a.knowledge_ids) !== JSON.stringify(b.knowledge_ids)) {
        if (kind !== 'methods' || !methodsFirst || !Array.isArray(b.knowledge_ids)) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
        const originalLinks = a.knowledge_ids ?? [];
        const added = b.knowledge_ids.filter(id => !originalLinks.includes(id));
        const retained = b.knowledge_ids.filter(id => originalLinks.includes(id));
        if (!added.length || new Set(added).size !== added.length
          || JSON.stringify(retained) !== JSON.stringify(originalLinks)
          || !hasScopedLinks(added, scopesForEntry(a))) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
        inventoryLinks[language].set(a.id, links(b));
      }
      if (kind==='visuals') {
        const outside=rows=>(rows ?? []).filter(row=>!sections.has(row.section_id));
        if (JSON.stringify(outside(a.notes))!==JSON.stringify(outside(b.notes))) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      }
      before[i]=null; after[i]=null;
    }
  }
  const linkedEntries = language => [...inventoryLinks[language]].sort(([leftId], [rightId]) => leftId.localeCompare(rightId));
  if (fingerprintV3Json(linkedEntries('en')) !== fingerprintV3Json(linkedEntries('zh-CN'))) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
  if (fingerprintV3Json(left)!==fingerprintV3Json(right)) fail('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
}
