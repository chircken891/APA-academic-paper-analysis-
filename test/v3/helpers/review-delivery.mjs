import { relatedReviewTargets } from '../../../scripts/v3/reading-review-lineage.mjs';
import { readFileSync } from 'node:fs';

function coverageRow(item,packet) {
  const {id,location,language,material_id}=item;
  const material=packet.review_materials.find(row=>row.id===material_id);
  const read=()=>readFileSync(material.content_ref.path,'utf8');
  const evidence_refs=[];
  const cite=(locator,target=material_id)=>evidence_refs.push({material_id:target,locator});
  const finding={paper_claim:item.kind==='science' || item.kind==='panel-link',statement:'The synthetic validation group achieved the reported result.',
    supported_meaning:'The study reports a held-out estimate.',comparison:'It compares test and validation performance.'};
  if (item.kind==='note') cite({kind:'block',id:read().match(/\^rf-([a-z0-9-]+)\s*$/mu)[1]});
  if (item.kind==='canvas') cite({kind:'card',id:JSON.parse(read()).nodes.find(node=>node.type==='text').id});
  if (item.kind==='knowledge') cite({kind:'definition',language:'en'});
  if (item.kind==='science') cite({kind:'module',id});
  if (item.kind==='panel-link') {
    cite({kind:'panel',visual_id:item.visual_id,panel:item.panel,slot:item.slot,language});
    if (item.definition_id) cite({kind:'definition',language},item.definition_id);
    Object.assign(finding,{measurement:'Held-out score',reference:'Synthetic comparison group',unit:'Score points',transformation:'Raw scale'});
  }
  if (['science','panel-link'].includes(item.kind)) {
    const source=packet.review_sources.find(row=>!item.source_id || row.source_id===item.source_id);
    evidence_refs.push({material_id:source.material_id,source_id:source.source_id,locator:{kind:'pdf-page',page:item.page ?? 1}});
  }
  return {id,location,status:'checked',finding,evidence_refs,evidence_location:'paper p.1, Figure 1'};
}

// Synthetic decisions for the isolated reading session fixtures only.
export function fixtureReviewDelivery(packet,issues=[]) {
  if (packet.evidence_baseline && packet.review_scope==='overall') for (const issue of issues) {
    issue.related_target_decisions??=relatedReviewTargets(issue,packet.review_scope_dependencies).map(({target_id,language})=>{
      const match=issue.repair_requirements?.find(row=>row.target.language===language && target_id==='editor:overview:'+row.target.id+'#'+language);
      return match ? {target_id,status:'repair',requirement_id:match.requirement_id}
        : {target_id,status:'exclude',reason:'The synthetic defect concerns only the assigned overview label or specific panel.'};
    });
  }
  return {
    coverage:packet.evidence_baseline ? packet.review_checklist.map(item=>coverageRow(item,packet)) : packet.review_checklist.map(({id,location})=>({
      id,location,status:'checked',finding:'The comparison and direction agree with the synthetic result module.',
      evidence_location:'paper p.1, Figure 1',
    })),
    knowledge_decisions:packet.knowledge_review_entries.map(row=>({
      knowledge_id:row.knowledge_id,
      decision:row.mode==='reused' ? 'reuse' : row.mode==='paper-specific' ? 'separate-application' : 'new',
      compared_paths:[...new Set([...(row.candidate_paths ?? []),row.registered_path].filter(Boolean))],
      target_paths:row.registered_path ? [row.registered_path] : [],
      reason:'The example matches the described method and its stated domain.',
      affected_locations:[row.candidate_path ?? 'findings'],
    })),
  };
}

export function fixtureKnowledgeHandoff(presentation) {
  return (presentation.knowledge ?? []).map(item=>({
    proposal_id:item.id,knowledge_ids:[item.id],compared_paths:[],target_paths:[],
    disposition:item.source_kind==='paper-fact' ? 'separate-application' : 'new',
    reason:'Synthetic method definition with a separate paper application.',
    section_ids:[presentation.sections[0].id],visual_ids:[],
  }));
}

export function fixtureRelatedOutcomes(packet,ref) {
  if (!ref.related_targets?.length) return {};
  return {related_target_outcomes:ref.related_targets.map(({target_id,requirement_id})=>{
    const target=packet.review_read_targets.find(row=>row.issue_id===ref.issue_id
      && row.review_receipt_fingerprint===ref.review_receipt_fingerprint && row.target_id===target_id && row.related_target);
    if (!target) throw new Error('Missing derived review target '+target_id);
    return {target_id,requirement_id,status:'resolved',finding:'The comparison label now identifies the specified group.',
      content_fingerprint:target.content_ref.sha256};
  })};
}
