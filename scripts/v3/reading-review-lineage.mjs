import { fingerprintV3Json } from './semantic-package-validator.mjs';

const text = value => typeof value === 'string' && Boolean(value.trim());
const repairOwners = new Set(['writer', 'editor', 'renderer', 'science']);
const reviewLanguages = ['en', 'zh-CN'];
const stableId = value => typeof value === 'string' && /^[\w][\w.-]*$/u.test(value);
const requirementKey = row => JSON.stringify([row.review_receipt_fingerprint, row.issue_id, row.requirement_id]);

export function reviewIssueReferences(review, receiptFingerprint, round, { includeMinor = false, withRequirements = false, strictRequirements = false,
  withRelatedTargets = false } = {}) {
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
    ...(strictRequirements && issue.severity === 'material' ? {
      original_observation:issue.original_observation, supported_meaning:issue.supported_meaning,
    } : {}),
    ...(withRequirements && issue.severity === 'material' ? {requirements: issueRequirements(issue, {strictRequirements})} : {}),
    ...(withRelatedTargets && issue.severity==='material' ? {related_targets:(issue.related_target_decisions ?? [])
      .filter(row=>row.status==='repair' && /^(?:editor|canvas):/u.test(row.target_id))
      .map(({target_id,requirement_id})=>({target_id,requirement_id}))} : {}),
  }] : []);
}

const scopeTargets = { section:'section_ids', knowledge:'knowledge_ids', visual:'visual_ids', 'editor-field':'editor_fields' };
const targetKey = ({ kind, id, panel, language }) => [kind + ':' + id, panel, language].filter(Boolean).join('#');

// Shared IDs and explicit application links are evidence of a possible
// dependency. A common number or an isolated heading confers no authority.
export function repairScopeDependencies(views, presentation, editor) {
  const rows = [];
  for (const view of views) {
    const language = view.language, edition = editor?.languages?.[language];
    for (const section of view.sections) {
      const attached = items => (items ?? []).filter(item => item.section_id === section.id
        || item.section_ids?.includes(section.id));
      const links = new Set(section.paragraphs.flatMap(paragraph =>
        [...paragraph.matchAll(/\(apa-knowledge:([\w.-]+)\)/gu)].map(match => match[1])));
      for (const item of view.knowledge_content ?? []) {
        if (item.application_section_ids?.includes(section.id)) links.add(item.id);
      }
      const visuals = new Set(section.paragraphs.flatMap(paragraph =>
        [...paragraph.matchAll(/\(apa-visual:([\w.-]+)\)/gu)].map(match => match[1])));
      const map = ['steps','findings'].flatMap(kind => attached(presentation?.map?.[kind]).map(({id}) => id));
      const argument = editor?.argument;
      const cards = [...map, ...attached(argument?.claims).map(({id})=>id),
        ...['question','conclusion'].filter(field=>argument?.[field]?.section_id===section.id)];
      rows.push({kind:'section',id:section.id,language,heading:section.heading,
        knowledge_ids:[...links].sort(),visual_ids:[...visuals].sort(),
        editor:{navigation:attached(edition?.sections).length,overview:attached(edition?.overview).length,
          methods:attached(edition?.methods).length,map_ids:[...new Set(cards)].sort()}});
    }
  }
  return rows;
}

function addScopeRequirements(issue, addedRequirements) {
  if (!addedRequirements.length) return issue;
  const repair_scope = {...issue.repair_scope};
  for (const {target} of addedRequirements) {
    const field = scopeTargets[target.kind];
    repair_scope[field] = [...new Set([...repair_scope[field],target.id])];
  }
  return {...issue,repair_scope,repair_requirements:[...issueRequirements(issue,{strictRequirements:true}),...addedRequirements]};
}

export function reviewWithRepairScopeAmendments(review, amendments, round) {
  const rows = (amendments ?? []).filter(row=>row.review_count===round);
  if (!rows.length || !review) return review;
  return {...review,issues:review.issues.map((issue,index)=>addScopeRequirements(issue,rows
    .filter(row=>row.proposal.issue_id==='issue-'+(index+1)).flatMap(row=>row.requirements)))};
}

// The caller supplies amendments from an authenticated Controller checkpoint.
// Original payloads and action IDs remain the historical dispatch evidence.
export function projectRepairScopePayload(payload, amendments, actionId) {
  if (payload?.revision_submission_profile!=='reading-revision-1.4') return payload;
  let result=payload;
  for (const row of amendments ?? []) {
    if (row.proposal.action_id!==actionId || !row.action_requirements.length) continue;
    const anchor=({review_receipt_fingerprint,issue_id})=>review_receipt_fingerprint===row.proposal.review_receipt_fingerprint
      && issue_id===row.proposal.issue_id;
    if (!result.repair_requirements?.some(ref=>anchor(ref)&&ref.requirement_id===row.proposal.requirement_id)) continue;
    const requireWithIdentity=row.action_requirements.map(requirement=>({
      review_receipt_fingerprint:row.proposal.review_receipt_fingerprint,issue_id:row.proposal.issue_id,
      ...requirement,locator_prefix:targetKey(requirement.target),
      evidence_locations:result.repair_requirements.find(ref=>anchor(ref)&&ref.requirement_id===row.proposal.requirement_id).evidence_locations,
    }));
    const issues=(result.issues ?? []).map(issue=>{
      if (!result.review_issue_refs?.some(ref=>anchor(ref) && issue.detail===ref.detail && issue.repair_owner===row.owner)) return issue;
      // Role payloads already contain projected requirements. Keep the
      // target/owner selection for the original action.
      return addScopeRequirements(issue,row.action_requirements);
    });
    result={...result,issues,repair_requirements:[...result.repair_requirements,...requireWithIdentity],
      review_issue_refs:result.review_issue_refs?.map(ref=>!anchor(ref) ? ref : ({...ref,
        repair_scope:{...ref.repair_scope,section_ids:[...new Set([...ref.repair_scope.section_ids,...row.requirements.map(req=>req.target.id)])]},
        requirements:[...ref.requirements,...row.requirements]})),
      repair_scope_fingerprint:row.scope_fingerprint,
    };
  }
  return result;
}

export function repairScopeFingerprint(reviewReceiptFingerprint, amendments) {
  return fingerprintV3Json({review_receipt_fingerprint:reviewReceiptFingerprint,
    amendment_fingerprints:(amendments ?? []).filter(row=>row.proposal.review_receipt_fingerprint===reviewReceiptFingerprint)
      .map(row=>row.amendment_fingerprint)});
}

export function planRepairScopeAmendment({proposal, reference, dependencyRows, actionLanguage, actionRole, originalReviewAction}) {
  const bad = (reason, field) => {
    const code='READING_FIRST_REPAIR_SCOPE_AMENDMENT_INVALID';
    throw Object.assign(new Error(code),{code,details:{reason,field}});
  };
  const base=reference?.requirements?.find(row=>row.requirement_id===proposal.requirement_id);
  if (!base || !['writer','editor'].includes(base.repair_owner)) bad('requirement_not_owned','requirement_id');
  const owner=base.repair_owner;
  const roleOwners={'english-writer':'writer','chinese-writer':'writer','translation':'writer','reading-editor':'editor'};
  if (!originalReviewAction && base.repair_owner!==roleOwners[actionRole]) bad('wrong_action_owner','action_id');
  if (!Array.isArray(proposal.targets) || !proposal.targets.length || proposal.targets.length>16) bad('expected_targets','targets');
  const requirements=[], read_targets=[], related_targets=[], used=new Set();
  const allowed=reference.affected_languages?.length ? reference.affected_languages : reviewLanguages;
  for (const [index,candidate] of proposal.targets.entries()) {
    const field='targets.'+index;
    const {kind,id,language,permission,completion_condition,relation}=candidate ?? {};
    if (Object.keys(candidate ?? {}).some(key=>!['kind','id','language','permission','completion_condition','relation'].includes(key))
      || kind!=='section' || !stableId(id) || !allowed.includes(language) || !['read','write'].includes(permission)
      || permission==='write' && !text(completion_condition)) bad('invalid_target',field);
    if (Object.keys(relation ?? {}).sort().join(',')!=='kind,knowledge_id,section_id'
      || relation.kind!=='shared-knowledge' || !stableId(relation.knowledge_id) || !stableId(relation.section_id)) bad('unverified_relationship',field+'.relation');
    const seed=dependencyRows.find(row=>row.id===relation.section_id && row.language===language);
    const candidateRow=dependencyRows.find(row=>row.id===id && row.language===language);
    const sameObject=base.target.kind==='knowledge' && base.target.id===relation.knowledge_id;
    const seedRelated=seed?.knowledge_ids.includes(relation.knowledge_id)
      && (base.target.kind==='section' && base.target.id===seed.id
        || base.target.kind==='knowledge' && seed.knowledge_ids.includes(base.target.id));
    if ((!sameObject && !seedRelated) || !candidateRow?.knowledge_ids.includes(relation.knowledge_id))
      bad('unverified_relationship',field+'.relation');
    const langs=permission==='write' ? allowed : [language];
    for (const targetLanguage of langs) {
      const target={kind,id,language:targetLanguage};
      const key=targetKey(target);
      if (used.has(key) || permission==='write' && reference.requirements.some(row=>targetKey(row.target)===key && row.repair_owner===owner))
        bad('duplicate_target',field);
      used.add(key);
      if (!dependencyRows.some(row=>row.id===id && row.language===targetLanguage && row.knowledge_ids.includes(relation.knowledge_id)))
        bad('missing_language_counterpart',field);
      if (permission==='read') read_targets.push(target);
      else {
        const requirement_id='amend-'+fingerprintV3Json([proposal.event_id,owner,key]).slice(7,31);
        requirements.push({target,repair_owner:owner,requirement_id,completion_condition});
        if (owner==='editor') {
          const edition=dependencyRows.find(row=>row.id===id && row.language===targetLanguage)?.editor;
          for (const field of ['navigation','overview','methods']) {
            if (edition?.[field]) related_targets.push({target_id:'editor:'+field+':'+id+'#'+targetLanguage,requirement_id});
          }
          for (const card of edition?.map_ids ?? []) {
            related_targets.push({target_id:'canvas:'+id+':'+card+'#'+targetLanguage,requirement_id});
          }
        }
      }
    }
  }
  return {owner,requirements,read_targets,related_targets,action_requirements:originalReviewAction ? []
    : requirements.filter(row=>!actionLanguage || row.target.language===actionLanguage)};
}

export function reviewFragmentPreview(before,after) {
  const raw=reviewTextHunks(before,after);
  const fragments=raw.slice(0,8).map(hunk=>({...hunk,before:hunk.before.slice(0,1100),after:hunk.after.slice(0,1100)}));
  const excerpt=after.slice(0,1000);
  return {fragments,fragment_count:raw.length,
    truncated:raw.length>8 || raw.some(hunk=>hunk.excerpt_only || hunk.before.length>1100 || hunk.after.length>1100)
      || !raw.length && after.length>1000,
    omitted_fragments:Math.max(0,raw.length-8),...(!raw.length&&excerpt?{unchanged_excerpt:excerpt}:{})};
}

export function relatedReviewTargets(issue, dependencies) {
  if (issue?.severity!=='material' || issue.repair_scope?.status!=='located') return [];
  const {section_ids=[],knowledge_ids=[],visual_ids=[]}=issue.repair_scope;
  if (![section_ids,knowledge_ids,visual_ids].every(Array.isArray)) return [];
  const langs=issue.affected_languages?.length ? issue.affected_languages : reviewLanguages;
  const eligible=(dependencies ?? []).filter(row=>langs.includes(row.language));
  const targetRows=new Map();
  const add=(relatedId, language, kind, id, owners, reason)=>{
    const key=relatedId+'#'+language;
    if (!targetRows.has(key)) targetRows.set(key,{target_id:key,kind,id,language,owners,reason});
  };
  for (const language of langs) {
    const rows=eligible.filter(row=>row.language===language);
    const known=new Set(knowledge_ids);
    for (const row of rows) {
      if (section_ids.includes(row.id) || row.knowledge_ids.some(id=>knowledge_ids.includes(id))) {
        for (const id of row.knowledge_ids) known.add(id);
      }
    }
    for (const row of rows) {
      const direct=section_ids.includes(row.id);
      const viaKnowledge=row.knowledge_ids.filter(id=>known.has(id));
      const viaVisual=row.visual_ids.filter(id=>visual_ids.includes(id));
      if (!direct && !viaKnowledge.length && !viaVisual.length) continue;
      if (viaKnowledge.length || viaVisual.length) add('section:'+row.id,language,'section',row.id,
        direct ? ['writer','editor'] : ['writer'],{knowledge_ids:viaKnowledge,visual_ids:viaVisual});
      for (const target of ['navigation','overview','methods']) {
        if (row.editor[target]) add('editor:'+target+':'+row.id,language,'section',row.id,['editor'],{field:target});
      }
      for (const id of row.editor.map_ids) {
        add('canvas:'+row.id+':'+id,language,'section',row.id,['editor'],{map_id:id});
      }
    }
  }
  return [...targetRows.values()].sort((a,b)=>a.target_id.localeCompare(b.target_id));
}

export function validateRelatedReviewTargets(review, dependencies) {
  const diagnostics=[];
  for (const [index,issue] of review.issues.entries()) {
    const targets=relatedReviewTargets(issue,dependencies);
    if (!targets.length && issue.related_target_decisions===undefined) continue;
    const candidates=new Map(targets.map(row=>[row.target_id,row]));
    const decisions=issue.related_target_decisions;
    const path='issues.'+index+'.related_target_decisions';
    const report=(field,reason,target_id)=>diagnostics.push({field,reason,...(target_id ? {target_id} : {})});
    const requirements=issueRequirements(issue,{strictRequirements:true});
    const seen=new Set();
    for (const [position,decision] of (Array.isArray(decisions) ? decisions : []).entries()) {
      const field=path+'.'+position,target=candidates.get(decision?.target_id);
      if (!target || seen.has(target.target_id)) {
        report(field,'duplicate_or_unknown_target',decision?.target_id);
        continue;
      }
      seen.add(target.target_id);
      const requirementsForTarget=requirements.filter(requirement=>requirement.target.kind===target.kind
        && requirement.target.id===target.id && requirement.target.language===target.language
        && target.owners.includes(requirement.repair_owner));
      if (decision.status==='repair') {
        if (Object.keys(decision).sort().join()!=='requirement_id,status,target_id'
          || !requirementsForTarget.some(row=>row.requirement_id===decision.requirement_id)) {
          report(field,'missing_matching_requirement',target.target_id);
        }
      } else if (decision.status==='exclude') {
        if (Object.keys(decision).sort().join()!=='reason,status,target_id' || !text(decision.reason)) {
          report(field,'missing_exclusion_reason',target.target_id);
        }
      } else report(field,'invalid_disposition',target.target_id);
    }
    for (const row of targets) if (!seen.has(row.target_id)) report(path,'missing_decision',row.target_id);
  }
  if (diagnostics.length) {
    const code='READING_REVIEW_RELATED_TARGETS_REQUIRED';
    throw Object.assign(new Error(code),{code,details:{diagnostics}});
  }
}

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

function strictIssueRequirements(issue, available, prefix) {
  const assigned = issue.repair_requirements;
  const findings = [];
  const report = (field, reason, detail = {}) => findings.push({field:prefix + field,reason,...detail});
  const allowed = issue.affected_languages?.length ? [...new Set(issue.affected_languages)] : reviewLanguages;
  for (const field of ['original_observation','supported_meaning']) {
    if (!text(issue[field])) report(field,'required');
  }
  const neutral = (target, owner) => ['path','gap'].includes(target.kind) || target.kind === 'visual' && owner === 'science';
  const canRepair = (kind, owner) => ({
    section:['writer','editor'], knowledge:['writer','editor'], visual:['science','writer','editor'],
    'editor-field':['editor'], gap:['science'], path:['renderer'],
  })[kind]?.includes(owner);
  const base = target => targetKey({...target,language:undefined});
  const expected = available.filter(target => target.kind !== 'path' || issue.repair_owner === 'renderer'
    || assigned?.some?.(row=>row?.target?.kind === 'path'));
  const expectedKeys = new Set(expected.map(base));
  const mustExplicitlyAssign = expected.length > 1 || expected.some(target => !canRepair(target.kind,issue.repair_owner)
    || !neutral(target,issue.repair_owner) && allowed.length > 1);
  let entries = assigned;
  if (assigned === undefined && !mustExplicitlyAssign) {
    entries = expected.map(target => ({requirement_id:'requirement-1', repair_owner:issue.repair_owner,
      target:{...target,...(!neutral(target,issue.repair_owner) ? {language:allowed[0]} : {})},
      completion_condition:issue.completion_condition}));
  }
  if (!expected.length && issue.repair_scope?.status !== 'unresolved') report('repair_scope','no_repair_target');
  if (!Array.isArray(entries) || expected.length && !entries.length) report('repair_requirements','explicit_targets_required');
  const identifiers = new Set(), covered = new Set(), byCondition = new Map(), targets = new Map();
  const normalizedCondition = value => value.trim().replace(/\s+/gu,' ');
  const umbrellaCondition = text(issue.completion_condition) ? normalizedCondition(issue.completion_condition) : '';
  for (const [index,row] of (Array.isArray(entries) ? entries : []).entries()) {
    const path = `repair_requirements.${index}`;
    if (!stableId(row?.requirement_id) || identifiers.has(row.requirement_id)) report(path+'.requirement_id','invalid_or_duplicate');
    else identifiers.add(row.requirement_id);
    if (!text(row?.completion_condition)) report(path+'.completion_condition','required');
    const {target,repair_owner:owner} = row ?? {};
    if (!target || Object.keys(target).some(key=>!['kind','id','panel','language'].includes(key))
      || !expectedKeys.has(base(target))) {
      report(path+'.target','unassigned_target');
      continue;
    }
    if (!canRepair(target.kind,owner)) report(path+'.repair_owner','cannot_modify_target',{target:base(target),owner});
    if (neutral(target,owner) ? target.language !== undefined : !allowed.includes(target.language)) {
      report(path+'.target.language','incorrect_language',{target:base(target),allowed_languages:neutral(target,owner) ? [] : allowed});
    }
    const key = targetKey(target), claimed = JSON.stringify([owner,key]);
    if (covered.has(claimed)) report(path+'.target','duplicate_target',{target:key,owner});
    covered.add(claimed);
    const rows = targets.get(base(target)) ?? [];
    rows.push(row);
    targets.set(base(target),rows);
    if (text(row.completion_condition)) {
      const condition = normalizedCondition(row.completion_condition);
      const previous = byCondition.get(condition);
      if (condition===umbrellaCondition && previous && previous!==base(target)) {
        report(path+'.completion_condition','copied_condition',{target:key,other_target:previous});
      }
      byCondition.set(condition,base(target));
    }
  }
  for (const target of expected) {
    const key = base(target);
    const supplied = (targets.get(key) ?? []).filter(row=>canRepair(target.kind,row.repair_owner));
    const localized = supplied.filter(row=>!neutral(target,row.repair_owner));
    if (!supplied.length) report('repair_requirements','missing_target',{target:key});
    if (localized.length) for (const language of allowed) {
      if (!localized.some(({target})=>target.language === language)) {
        report('repair_requirements','missing_language',{target:targetKey({...target,language})});
      }
    }
  }
  if (expected.length && ![...targets.values()].flat().some(row=>row.repair_owner===issue.repair_owner)) {
    report('repair_requirements.repair_owner','missing_primary_owner',{owner:issue.repair_owner});
  }
  if (findings.length) {
    const code = 'READING_REVIEW_REPAIR_REQUIREMENT_INVALID';
    throw Object.assign(new Error(code),{code,details:{field:findings[0].field,findings}});
  }
  return entries.map(({requirement_id,repair_owner,target,completion_condition})=>({requirement_id,repair_owner,target,completion_condition}));
}

function issueRequirements(issue, {strictRequirements = false, prefix = ''} = {}) {
  if (strictRequirements) {
    const scope = issue.repair_scope ?? {};
    const malformed = [...Object.values(scopeTargets),'chart_panels']
      .filter(key=>scope[key] !== undefined && (!Array.isArray(scope[key]) || key==='chart_panels' && scope[key].some(row=>!row)));
    if (issue.affected_paths !== undefined && !Array.isArray(issue.affected_paths)) malformed.push('affected_paths');
    if (malformed.length) {
      const code = 'READING_REVIEW_REPAIR_REQUIREMENT_INVALID';
      const findings = malformed.map(key=>({field:prefix+(key==='affected_paths' ? key : `repair_scope.${key}`),reason:'expected_target_list'}));
      throw Object.assign(new Error(code),{code,details:{field:findings[0].field,findings}});
    }
  }
  const available = issueTargets(issue);
  if (strictRequirements) return strictIssueRequirements(issue,available,prefix);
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

export function materialRepairOwners(issue, {strictRequirements = false} = {}) {
  if (!issue.repair_requirements) return [issue];
  const grouped = Map.groupBy(issueRequirements(issue,{strictRequirements}), row => row.repair_owner);
  if (grouped.size < 2) return [issue];
  return [...grouped].map(([repair_owner,requirements]) => {
    const repair_scope = {status:issue.repair_scope?.status};
    for (const [kind,field] of Object.entries(scopeTargets)) {
      repair_scope[field] = [...new Set(requirements.filter(row=>row.target.kind===kind).map(row=>row.target.id))];
    }
    const chart_panels = issue.repair_scope?.chart_panels?.filter(row => requirements.some(({target}) =>
      target.kind === 'visual' && row.visual_id === target.id && row.panel === (target.panel ?? null)));
    if (chart_panels?.length) repair_scope.chart_panels = chart_panels;
    const affectedLanguages = [...new Set(requirements.flatMap(({target}) => target.language ? [target.language] : issue.affected_languages ?? ['en','zh-CN']))];
    const ownedPaths = requirements.filter(({target})=>target.kind==='path').map(({target})=>target.id);
    return {...issue,repair_owner,repair_scope,affected_languages:affectedLanguages,repair_requirements:requirements,
      ...(strictRequirements && repair_owner==='renderer' ? {affected_paths:ownedPaths} : {})};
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

export function validateVerifierDecisions(review, priorReferences, {withRequirements = false, strictRequirements = false, localTargets, scopedEvidence} = {}) {
  function invalid(field) {
    const code = 'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED';
    throw Object.assign(new Error(code + ': ' + field), {code, details:{field}});
  }
  const currentIssues = new Map();
  const requirementFindings = [];
  review.issues.forEach((issue, index) => {
    const id = 'issue-' + (index + 1);
    currentIssues.set(id, {issue, index});
    if (!text(issue.evidence_location)) invalid(`issues.${index}.evidence_location`);
    if (issue.severity === 'material') {
      if (!text(issue.completion_condition)) invalid(`issues.${index}.completion_condition`);
      if (withRequirements) {
        let requirements;
        try { requirements = issueRequirements(issue,{strictRequirements,prefix:`issues.${index}.`}); }
        catch (error) {
          if (!strictRequirements || !error.details?.findings) throw error;
          requirementFindings.push(...error.details.findings);
          return;
        }
        // Validate new Verifier output before it can be split among repair owners.
        // References to previously accepted reviews keep their recorded requirements.
        if (!strictRequirements && issue.repair_requirements !== undefined) {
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
  if (requirementFindings.length) {
    const code = 'READING_REVIEW_REPAIR_REQUIREMENT_INVALID';
    throw Object.assign(new Error(code),{code,details:{field:requirementFindings[0].field,findings:requirementFindings}});
  }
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
      if (strictRequirements) for (const item of components) {
        if (item.status === 'unresolved' && !['criterion_not_met','missing_evidence'].includes(item.reason)) {
          invalid(`${field}.requirement_outcomes.${item.requirement_id}.reason`);
        }
        if (scopedEvidence && (item.status==='resolved' || item.target_id!==undefined || item.content_fingerprint!==undefined)) {
          const chosen=scopedEvidence.find(entry=>entry.review_receipt_fingerprint===ref.review_receipt_fingerprint
            && entry.issue_id===ref.issue_id && entry.target_id===item.target_id
            && entry.related_target!==true && entry.content_fingerprint===item.content_fingerprint
            && entry.requirement_ids.includes(item.requirement_id));
          if (!chosen) invalid(`${field}.requirement_outcomes.${item.requirement_id}.target_evidence`);
        }
      }
      if (scopedEvidence && (ref.related_targets?.length || row.related_target_outcomes!==undefined)) {
        const targets=ref.related_targets ?? [];
        const outcomes=row.related_target_outcomes;
        const relatedField=field+'.related_target_outcomes';
        if (!Array.isArray(outcomes) || outcomes.length!==targets.length
          || targets.some(target=>outcomes.filter(item=>item?.target_id===target.target_id && item.requirement_id===target.requirement_id).length!==1)) {
          invalid(relatedField);
        }
        for (const item of outcomes) {
          const location=relatedField+'.'+item.target_id;
          const parent=components.find(component=>component.requirement_id===item.requirement_id);
          if (!['resolved','unresolved'].includes(item.status) || !text(item.finding)
            || item.status==='unresolved' && (parent.status==='resolved' || !['criterion_not_met','missing_evidence'].includes(item.reason))) invalid(location);
          if (item.status==='resolved' || item.content_fingerprint!==undefined) {
            if (!scopedEvidence.some(entry=>entry.review_receipt_fingerprint===ref.review_receipt_fingerprint
              && entry.issue_id===ref.issue_id && entry.target_id===item.target_id && entry.related_target===true
              && entry.content_fingerprint===item.content_fingerprint && entry.requirement_ids.includes(item.requirement_id))) {
              invalid(location+'.target_evidence');
            }
          }
        }
      }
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

export function summarizeReviewRequirements(review, priorReferences) {
  const expected = new Set((priorReferences ?? []).filter(row=>row.severity==='material')
    .map(row=>JSON.stringify([row.review_receipt_fingerprint,row.issue_id])));
  const summary = {resolved_original:0,partially_resolved_original:0,pending_original:0,
    insufficient_evidence_requirements:0,new_material:0};
  for (const row of review.issue_outcomes ?? []) {
    if (!expected.has(JSON.stringify([row.review_receipt_fingerprint,row.issue_id]))) continue;
    const parts = row.requirement_outcomes ?? [];
    if (row.status==='resolved') summary.resolved_original++;
    else if (parts.some(part=>part.status==='resolved')) summary.partially_resolved_original++;
    else summary.pending_original++;
    summary.insufficient_evidence_requirements += parts.filter(part=>part.status==='unresolved' && part.reason==='missing_evidence').length;
  }
  summary.new_material = (review.new_issue_ids ?? []).filter(id=>
    review.issues?.[Number(id.replace(/^issue-/u,''))-1]?.severity==='material').length;
  return summary;
}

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
