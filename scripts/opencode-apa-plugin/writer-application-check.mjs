import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectedRolePayload } from './roles-materials.mjs';
import { supportsEvidenceRevision, supportsRevisionSubmission, supportsStrictRevision } from './revision-contracts.mjs';

// Use the run's own validator. Return only identifiers to the controller.
const [modulePath, draftPath] = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, 'utf8'));
const shortId = id => typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[\u0000-\u001f]/u.test(id);
const sectionsFor = (view, id) => {
  const sections = view.knowledge_content?.find(item => item.id === id)?.application_section_ids;
  return Array.isArray(sections) ? sections.filter(shortId).slice(0, 8) : [];
};
let result;
let payloadEvidenceBaseline;
if (modulePath === '--verify-revision' || modulePath === '--verify-output') {
  const { runRoot, instruction, view } = input;
  let { payload } = await projectedRolePayload({
    runRoot,request:{instruction_file:instruction},codeRoot:resolve(dirname(draftPath),'..','..'),
    action:{action_id:input.actionId},repairScopeAmendments:input.repairScopeAmendments,
  });
  if (supportsEvidenceRevision(payload.revision_submission_profile)) payloadEvidenceBaseline = payload.evidence_baseline;
  const { validateReadingFirstWriterRevision, validateReadingRoleDraft, repairDeclarationChanges, inferRepairDeclarations } = await import(pathToFileURL(draftPath));
  let assembled = view;
  try {
    if (modulePath === '--verify-output' && input.role === 'translation') {
      const { checkTranslationProgress, completeTranslationResult, verifyTranslationInputReferences } =
        await import(new URL('./reading-translation-progress.mjs',pathToFileURL(draftPath)));
      verifyTranslationInputReferences(payload);
      const context = JSON.parse(readFileSync(payload.translation_context_ref.path,'utf8'));
      const sourceView = JSON.parse(readFileSync(payload.source_view_ref.path,'utf8'));
      const progress = { artifactRoot:runRoot, task:input.task, runId:input.runId, sourceView, nativeOutput:view, instructionProfile:'configured-reading-2.4' };
      checkTranslationProgress(progress);
      assembled = completeTranslationResult({...progress,input:payload}).value;
      const resolutions = (sourceView.enrichment_consumption ?? []).map(({gap_id,section_heading})=>
        ({gap_id,target_sections:[section_heading]}));
      payload = {...context,...payload,source_view:sourceView,
        enrichment_context:context.enrichment_context ?? {resolutions}};
    }
    if (payload.views && payload.views_fingerprint && supportsRevisionSubmission(payload.revision_submission_profile)) {
      const { assertEditorRepairScope } = await import(new URL('./reading-first-repair-scope.mjs',pathToFileURL(draftPath)));
      const { validateReadingFirstEditor, inspectReadingFirstEditorDiagnostics } = await import(new URL('./reading-first-editor.mjs',pathToFileURL(draftPath)));
      if (payload.prior_editor) assertEditorRepairScope(payload.prior_editor,view,{issues:payload.issues},payload.presentation,{strictRequirements:supportsStrictRevision(payload.revision_submission_profile)});
      const options = {editor:view,views:payload.views,presentation:payload.presentation,expandedMethodIndex:payload.expanded_method_index,stagedResearchMap:payload.staged_research_map};
      if (modulePath === '--verify-output') {
        const diagnostics = inspectReadingFirstEditorDiagnostics(options);
        if (diagnostics.length) throw Object.assign(new Error(diagnostics[0].code), { code:diagnostics[0].code, details:{...diagnostics[0].details,diagnostics} });
      }
      validateReadingFirstEditor(options);
      result = {changed_fields:[]};
    } else if (modulePath === '--verify-output') {
      const changed_fields = validateReadingRoleDraft({payload,view:assembled,role:input.role,artifactRoot:runRoot});
      if (input.role==='integration' && payload.knowledge_catalog) {
        const {readReadingKnowledgeCatalog}=await import(new URL('./reading-first-knowledge-registry.mjs',pathToFileURL(draftPath)));
        const {validateReadingScienceKnowledgeHandoff}=await import(new URL('./reading-first-knowledge.mjs',pathToFileURL(draftPath)));
        const catalog=await readReadingKnowledgeCatalog({runRoot,runId:input.runId,descriptor:payload.knowledge_catalog});
        validateReadingScienceKnowledgeHandoff({handoff:view.knowledge_handoff,presentation:view.presentation,catalog});
      }
      const sources = payload.sources ?? payload.results_resources?.sources;
      if (payload.source_language && ['evidence','methods','results','interpretation','scientific-reading','integration'].includes(input.role)) {
        const { assertSourceOnlyContent, readingPresentationSourceText } = await import(new URL('./reading-language-handoff.mjs',pathToFileURL(draftPath)));
        assertSourceOnlyContent(view,payload.source_language);
        if (Array.isArray(sources) && !view.resolutions) {
          const handoff = await import(new URL('./methods-first-handoff.mjs',pathToFileURL(draftPath)));
          if (input.role === 'evidence') handoff.evidenceResultInventory(view,sources);
          if (['results','interpretation','integration'].includes(input.role)) {
            const upstream = Object.fromEntries(Object.entries(payload.upstream ?? {}).map(([role,row])=>[role,row.content]));
            handoff.assertResultModules(view,sources,{ role:input.role,upstream });
          }
          if (input.role === 'integration') {
            handoff.assertMethodsFirstScience(view,sources,{ sourceLanguage:payload.source_language });
            readingPresentationSourceText(view.presentation,payload.source_language);
          }
        }
      }
      result = {changed_fields};
    } else {
      const pendingGaps = input.partial ? [] : undefined;
      result = { changed_fields:validateReadingFirstWriterRevision({payload,view,pendingGaps}),
        ...(pendingGaps?.length ? {pending_gap_ids:pendingGaps} : {})};
    }
  }
  catch (error) {
    if (!shortId(error.code)) throw error;
    result = { code: error.code, ...error.details,
      ...(shortId(error.knowledge_id) ? { knowledge_id: error.knowledge_id, section_ids: sectionsFor(view, error.knowledge_id) } : {}) };
  }
  if (modulePath === '--verify-output' && !result.code && payload.repair_requirements?.length) {
    const { validateRepairDeclarations } = await import(new URL('./reading-review-lineage.mjs',pathToFileURL(draftPath)));
    try {
      const declarations = input.infer_declarations && inferRepairDeclarations
        ? inferRepairDeclarations(payload,assembled,input.declarations) : input.declarations ?? [];
      validateRepairDeclarations({requirements:payload.repair_requirements,declarations,
      changed:repairDeclarationChanges?.(undefined,payload,assembled)});
      if (input.infer_declarations) result.declarations=declarations;
    }
    catch (error) { result = { code:error.code ?? 'APA_ROLE_REPAIR_DECLARATIONS_INVALID',...error.details }; }
  }
} else {
  const { applyReadingFirstKnowledgeContent } = await import(pathToFileURL(modulePath));
  const view = JSON.parse(readFileSync(draftPath, 'utf8'));
  result = {};
  try { applyReadingFirstKnowledgeContent({ presentation: input, views: [view] }); }
  catch (error) {
    if (error.code !== 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID' || !shortId(error.knowledge_id)) throw error;
    result = { knowledge_id: error.knowledge_id, section_ids: sectionsFor(view, error.knowledge_id) };
  }
}
if (typeof payloadEvidenceBaseline === 'string') result.baseline_fingerprint = payloadEvidenceBaseline;
process.stdout.write(JSON.stringify(result));
