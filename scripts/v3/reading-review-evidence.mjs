import { execFileSync } from 'node:child_process';
import { openSync, readSync, closeSync } from 'node:fs';
import { posix } from 'node:path';
import { fingerprintV3Json as fingerprint } from './semantic-package-validator.mjs';

const short = value => fingerprint(value).slice(7,31);
const page = n => Number.isSafeInteger(n) && n > 0;
const fact = value => typeof value === 'string' && !!value.trim() && !/^(ok|yes|no|checked|correct|verified|pass|n\/a|same|一致|已核对|通过|正确|无误)[.!。！]*$/iu.test(value.trim());
const roleFor = {'study-design':'methods','result-modules':'results','author-interpretation':'interpretation','figure-and-table-evidence':'results'};
const heading = language => language === 'en' ? 'English' : '中文';

function physicalPages(source, python) {
  // Only the frozen Results interpreter may inspect a PDF. If unavailable, retain
  // individual pages witnessed in the parser, never infer a contiguous range.
  if (!python) return;
  const header=Buffer.alloc(1024), fd=openSync(source.path,'r');
  try { readSync(fd,header,0,header.length,0); } finally { closeSync(fd); }
  if (!header.includes('%PDF-')) return;
  try {
    const count = Number(execFileSync(python,['-c','import fitz,sys\nwith fitz.open(sys.argv[1]) as doc: print(doc.page_count)',source.path],
      {encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','ignore']}));
    if (page(count)) return count;
  } catch { /* Leave the extent unknown. */ }
}

function sourceDirectory(sources, python, parsed, grant, seed) {
  return sources.filter(row=>/\.pdf$/iu.test(row.path)).flatMap(source=>{
    const allowed = grant?.filter(row=>row.source_id===source.id).map(row=>row.locator.page);
    if (allowed && !allowed.length) return [];
    const count = physicalPages(source,python);
    const known = new Set(parsed.get(source.id)?.map(row=>row.page).filter(page));
    const pages = (allowed ?? (source.page ? [source.page] : count ? undefined : [...known]))
      ?.filter(n=>page(n) && (!source.page || n===source.page) && (count ? n<=count : known.has(n)));
    const scope = {source_id:source.id,sha256:source.sha256,...(count ? {page_count:count} : {}),...(pages ? {pages:[...new Set(pages)]} : {})};
    return [{...scope,material_id:'pdf-'+short([seed,scope,source.sha256])}];
  });
}

export function reviewPageGranted(source, ref) {
  const n=ref?.locator?.page;
  return !!source && source.source_id===ref?.source_id && ref.locator?.kind==='pdf-page' && page(n)
    && (source.pages ? source.pages.includes(n) : n<=source.page_count);
}

function renderedLinks(text, path, visual) {
  const lines=text.split(/\r?\n/u);
  const marker=lines.findIndex(line=>line.trimEnd().endsWith('^rf-visual-'+visual.id));
  if (marker<0) return [];
  const chartLine=i=>/^\*\*(?:Chart type|图型)\*\*[:：]/u.test(lines[i] ?? '');
  // The compact renderer places the block marker before the links, the
  // expanded renderer places it in the caption after the image.
  const above=lines[marker-2]?.startsWith('![');
  const line=above ? marker-4 : marker+2;
  if (!chartLine(line)) return [];
  return [...lines[line].matchAll(/\[([^\n]*?)\]\(([^)\n]+)\)/gu)].map(match=>{
    try {
      const [file,anchor]=match[2].split('#');
      return {path:posix.normalize(posix.join(posix.dirname(path),decodeURIComponent(file))),anchor:decodeURIComponent(anchor ?? ''),label:match[1]};
    } catch { return null; }
  });
}

function definition(text,language) {
  const section=text.split(/^## /mu).find(block=>block.split(/\r?\n/u)[0]===heading(language));
  return section?.split(/\r?\n/u).slice(1).join('\n').trim() || '';
}

export function panelChecklist({visuals,notes,knowledge,entries,changes,local,refs,panelKeys}) {
  const rows=[];
  for (const visual of visuals ?? []) for (const note of notes) {
    const {language,path}=note;
    const links=renderedLinks(note.text,path,visual);
    const positions=new Map();
    for (const [index,type] of (visual.chart_types ?? []).entries()) for (const panel of panelKeys(type.panel)) {
      const slot=positions.get(panel) ?? 0;
      positions.set(panel,slot+1);
      const matches=row=>row.visual_id===visual.id && (row.panel===panel || panel?.startsWith(row.panel+' '));
      const related=changes.filter(matches);
      if (local && !related.length && !refs.some(ref=>ref.repair_scope?.chart_panels?.some(matches)
        || ref.repair_scope?.knowledge_ids?.includes(type.knowledge_id))) continue;
      const entry=entries.find(row=>row.knowledge_id===type.knowledge_id);
      const expected=entry?.registered_path ?? entry?.candidate_path;
      const link=links[index], target=knowledge.get(link?.path);
      const explanation=target && definition(target.text,language);
      const link_status=!link ? 'missing-link' : link.path!==expected || link.anchor!==heading(language) ? 'wrong-target'
        : !explanation ? 'missing-explanation' : 'linked';
      const key=[visual.id,panel,language,slot];
      rows.push({kind:'panel-link',id:'panel-'+short(key),location:JSON.stringify(key),visual_id:visual.id,panel,language,slot,
        material_id:note.id,knowledge_id:type.knowledge_id,expected_path:expected ?? null,actual_path:link?.path ?? null,
        actual_anchor:link?.anchor ?? null,label:link?.label ?? null,link_status,
        ...(explanation ? {definition_id:target.id,definition_sha256:fingerprint(explanation)} : {}),
        source_id:visual.source_id,page:visual.locator?.page ?? visual.page,
        changes:related.map(({gap_id,action})=>({gap_id,action}))});
    }
  }
  return rows;
}

export function evidenceBaseline(payload) {
  const {review_materials,review_checklist,review_sources,review_issue_refs,review_scope,review_source_refs,review_scope_dependencies,
    review_crop_assignments,knowledge_review_entries,review_read_targets,review_baseline}=payload;
  return fingerprint([review_scope,review_scope_dependencies ?? [],review_materials,review_checklist,review_sources,review_issue_refs ?? [],review_source_refs ?? [],
    review_crop_assignments ?? [],knowledge_review_entries, (review_read_targets ?? review_baseline?.assigned ?? []).map(row=>row.content_ref)]);
}

export function bindReviewEvidence({payload,context,read,seed,python,panelKeys,scope,entries}) {
  const notes=[], knowledge=new Map(), parsed=new Map(), index={}, roles=new Map();
  const {review_checklist:checklist,review_materials:materials}=payload;
  for (const row of materials) {
    const {kind,content_ref:file}=row;
    const old=row.id;
    const id=row.id=(old.startsWith('accepted-') ? 'accepted-'+kind : kind)+'-'+short([seed,old,file.sha256]);
    const item=checklist.find(entry=>entry.id===old);
    if (item) item.material_id=id;
    const path=file.note_path;
    if (kind==='note') {
      const text=read(file), language=payload.presentation.notes.find(note=>note.path===path).language;
      notes.push({id,path,language,text});
      index[id]={language,blocks:[...text.matchAll(/\^rf-([a-z0-9-]+)\s*$/gmu)].map(match=>match[1])};
    } else if (kind==='canvas') {
      const canvas=JSON.parse(read(file));
      index[id]={cards:canvas.nodes.filter(node=>node.type==='text').map(node=>node.id),
        edges:canvas.edges.map(edge=>[edge.fromNode,edge.toNode])};
    } else if (kind==='knowledge') {
      const text=read(file);
      knowledge.set(path,{text,id});
      index[id]={languages:['en','zh-CN'].filter(language=>definition(text,language))};
    } else if (kind==='parser') {
      const source_id=row.source_id ?? old.slice('parser-'.length);
      row.source_id=source_id;
      const blocks=JSON.parse(read(file));
      const pages=(Array.isArray(blocks) ? blocks : []).map(block=>({page:Number.isSafeInteger(block?.page_idx) ? block.page_idx+1 : null}));
      parsed.set(source_id,pages);
      index[id]={source_id,pages};
    } else if (Object.values(roleFor).includes(kind)) {
      const content=JSON.parse(read(file));
      if (!roles.has(kind)) roles.set(kind,id);
      index[id]={items:(content.result_modules ?? []).map(item=>item.id).filter(Boolean)};
    }
  }
  for (const item of checklist.filter(row=>row.kind==='science')) {
    item.role=roleFor[item.id];
    item.material_id=roles.get(item.role) ?? null;
    item.location='handoff/'+item.role+'/'+item.id;
  }
  const local=payload.review_scope==='local';
  payload.review_sources=sourceDirectory(context.sources,python,parsed,local ? payload.review_source_refs ?? [] : undefined,seed);
  checklist.push(...panelChecklist({visuals:context.presentation.visuals,notes,knowledge,entries,changes:payload.chart_link_reviews,
    local,refs:payload.review_issue_refs ?? [],panelKeys}));
  context.evidence_index=index;
  context.evidence_baseline=payload.evidence_baseline=evidenceBaseline({...payload,review_baseline:scope});
}

export function checkReviewEvidence(value,payload,context,matchIssue) {
  const items=new Map(payload.review_checklist.map(row=>[row.id,row]));
  const materials=new Map(payload.review_materials.map(row=>[row.id,row]));
  const checked=new Set(), findings=[];
  const add=(id,field,reason,expected)=>findings.push({id,field,reason,expected,next:'Use the frozen checklist and cite the exact assigned material and locator.'});
  const coverage=Array.isArray(value.coverage) ? value.coverage : [];
  for (const [i,row] of coverage.entries()) {
    const item=items.get(row?.id);
    const id=typeof row?.id==='string' ? row.id : null;
    const report=(field,reason,expected)=>add(id,'coverage.'+i+'.'+field,reason,expected);
    if (!item || checked.has(id)) { report('id',item ? 'duplicate-object' : 'unassigned-object','one checklist ID'); continue; }
    checked.add(id);
    const status=row.status;
    const path=materials.get(item.material_id)?.content_ref.note_path;
    if (Object.hasOwn(row,'path') && row.path!==path) report('path','object-location-conflict',path ?? null);
    for (const key of ['location','role','actual_anchor','definition_id','language','knowledge_id','visual_id','panel','slot','material_id','actual_path','expected_path','source_id','page','definition_sha256']) {
      if (Object.hasOwn(row,key) && row[key]!==item[key]) report(key,'object-location-conflict',item[key] ?? null);
    }
    if (!['checked','material_issue','unavailable'].includes(status)) report('status','invalid-status','checked, material_issue or unavailable');
    if (status==='material_issue') {
      const reason=matchIssue(item,row);
      if (reason) report('requirement_id',reason,'current issue and corresponding requirement');
    }
    const unavailable=status==='unavailable';
    if (unavailable) {
      for (const key of ['missing_evidence','impact','attempted_alternative']) if (!fact(row[key])) report(key,'missing-limit','specific evidence limit');
    }
    if (!unavailable && !['science','panel-link'].includes(item.kind) && typeof row.finding?.paper_claim!=='boolean')
      report('finding.paper_claim','missing-claim-type','true for paper-specific scientific facts, false for presentation or general principles');
    if (row.recalculation!==undefined && (row.recalculation?.status!=='not_run' || !fact(row.recalculation.missing_data)))
      report('recalculation','invalid-recalculation','not_run and missing_data');
    const panel=item.kind==='panel-link';
    if (panel && status==='checked' && (item.link_status!=='linked' || item.changes.some(change=>change.action==='unresolved')))
      report('status','unresolved-panel',item.link_status==='linked' ? 'unresolved' : item.link_status);
    if (!unavailable) for (const field of ['statement','supported_meaning','comparison',...(panel ? ['measurement','reference','unit','transformation'] : [])]) {
      if (!fact(row.finding?.[field])) report('finding.'+field,'missing-fact','specific comparison facts');
    }
    const refs=Array.isArray(row.evidence_refs) ? row.evidence_refs : [];
    const cited=new Set();
    let original=false;
    for (const [n,ref] of refs.entries()) {
      const key='evidence_refs.'+n;
      const material=materials.get(ref?.material_id);
      const locator=ref?.locator;
      const source=payload.review_sources.find(entry=>entry.material_id===ref?.material_id);
      const data=context.evidence_index[ref?.material_id];
      if (!source && !material) { report(key+'.material_id','unassigned-material','current material ID'); continue; }
      if (source || material?.kind==='parser') {
        if (ref.sha256!==undefined && ref.sha256!==(source?.sha256 ?? material?.content_ref.sha256))
          report(key+'.sha256','stale-material',source?.sha256 ?? material?.content_ref.sha256);
        const pdf=source ?? payload.review_sources.find(entry=>entry.source_id===data.source_id);
        const valid=source ? reviewPageGranted(pdf,ref) : locator?.kind==='parser-block' && Number.isSafeInteger(locator.index)
          && data.pages[locator.index]?.page===locator.page && ref.source_id===data.source_id
          && reviewPageGranted(pdf,{source_id:ref.source_id,locator:{kind:'pdf-page',page:locator.page}});
        if (!valid || panel && (ref.source_id!==item.source_id || locator?.page!==item.page || !source))
          report(key+'.locator','unassigned-page',panel ? [item.source_id,item.page] : pdf ?? 'authorized PDF page');
        else original=true;
        continue;
      }
      const definitionRef=panel && ref.material_id===item.definition_id;
      if (!data || !definitionRef && ref.material_id!==item.material_id) { report(key+'.material_id','wrong-object',item.material_id); continue; }
      const file=material.content_ref;
      if (ref.sha256!==undefined && ref.sha256!==file.sha256 || ref.path!==undefined && ref.path!==file.note_path ||
        ref.language!==undefined && ref.language!==(item.language ?? locator?.language)) report(key,'stale-material',file.sha256);
      let valid=false;
      if (definitionRef || item.kind==='knowledge') valid=locator?.kind==='definition' && data.languages.includes(locator.language)
        && (!definitionRef || locator.language===item.language);
      else if (panel) valid=locator?.kind==='panel' && ['visual_id','panel','slot','language'].every(k=>locator[k]===item[k]);
      else if (item.kind==='note') valid=locator?.kind==='block' && data.blocks.includes(locator.id);
      else if (item.kind==='canvas') valid=locator?.kind==='card' && data.cards.includes(locator.id)
        && (locator.to===undefined || data.edges.some(([from,to])=>from===locator.id && to===locator.to));
      else if (item.kind==='science') valid=locator?.kind==='module' && locator.id===item.id &&
        (locator.item_id===undefined || data.items.includes(locator.item_id));
      if (locator?.language!==undefined && item.language && locator.language!==item.language) valid=false;
      if (!valid) report(key+'.locator','missing-anchor',item.kind);
      else cited.add(ref.material_id);
    }
    if (!unavailable) {
      for (const target of [item.material_id,...(panel && item.definition_id ? [item.definition_id] : [])]) {
        if (!target || !cited.has(target)) report('evidence_refs','missing-object-reference',target ?? item.kind);
      }
      const acceptedPages=refs.filter(ref=>['parser-block','pdf-page'].includes(ref?.locator?.kind)).map(ref=>ref.locator.page);
      if (typeof row.evidence_location==='string' && /^(?:p(?:age)?\.?\s*|物理页\s*)\d+$/iu.test(row.evidence_location.trim())
        && !acceptedPages.includes(Number(row.evidence_location.match(/\d+/u)[0]))) report('evidence_location','page-display-conflict',acceptedPages);
      if ((panel || item.kind==='science' || row.finding?.paper_claim===true) && !original)
        report('evidence_refs','missing-source','authorized source page');
    }
  }
  for (const id of items.keys()) if (!checked.has(id)) add(id,'coverage','missing-object',id);
  return findings;
}
