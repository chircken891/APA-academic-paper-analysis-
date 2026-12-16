import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync, lstatSync, realpathSync, cpSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectApaConfig, resolveApaConfig } from '../lib/apa-config.mjs';
import { supportsStrictRevision, CURRENT_REVISION_SUBMISSION, supportsRevisionSubmission, supportsScopedRevision, configuredReadingProfile, DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, isMethodsFirstReadingProfile, isContentCompleteReadingProfile } from '../lib/reading-profiles.mjs';
import { createConfiguredApaRoleModelPolicy, resolveApaRoleModel, buildHostDispatchArguments, OPENCODE_GO_ACTION, validExternalApiBudget, validHostApiAuthorization, configuredHostApiAuthorization } from '../apa-model-policy.mjs';
import { SCIENCE_INDEX_PROFILE, REQUIRED_SCIENCE_INDEX_PROFILE, createReadingFirstRunControl, fingerprintReadingFirst, getReadingFirstPresentation, renderReadingFirstNotes, snapshotReadingFirstRuntime, getReadingFirstState, recordReadingFirstCandidateInventory } from './reading-first-runtime.mjs';
import { exportReadingFirstPreview, inspectReadingFirstCandidate, readingFirstPreviewSourceBinding } from './reading-first-preview.mjs';
import { emitApprovedRunStep, createCurrentMineruBaselinePort, createExternalApiDispatch, INSTRUCTION_PATH_DISPATCH_PROFILE, assertHostApiMaterialScope } from './phase21-runner.mjs';
import { getRoleReplyContract } from './role-reply-contract.mjs';
import { readCommittedReadingFirstKnowledgeRegistry, assertCommittedReadingFirstKnowledgeRegistry } from './reading-first-knowledge-registry.mjs';
import { matchPlannedReadingFirstKnowledge, readPlannedReadingFirstKnowledge, recordPlannedReadingFirstKnowledge } from './reading-first-knowledge-plans.mjs';
import { COMPACTION_POLICY } from './reading-compaction.mjs';
import { inspectReadingRuntime } from './reading-runtime-binding.mjs';
import { prepareReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';
import { readingSessionIntake, hasReadingSessionContinuation, readingSessionFrozenLanguageHandoff, readingSessionFrozenRevisionProfile, readingSessionSourcePreparation, readingSessionFrozenRolePolicy, readingSessionFrozenEvalRetention } from './reading-session-continuation.mjs';
import { evalRetentionPolicy, validatedEvalPolicy } from './reading-eval-policy.mjs';
import { registerReadingRuntimeCleanupFiles } from './reading-runtime-cleanup.mjs';
import { CLIPPINGS_SOURCE_POLICY, READ_ONLY_SOURCE_ACCESS, assertReadingSourceOutputPath, prepareReadingSources } from './reading-source-policy.mjs';
import { SOURCE_ONLY_LANGUAGE_HANDOFF, sourceOnlyLanguage } from './reading-language-handoff.mjs';
import { assignOpenCodeGoVisualSources } from './opencode-go-results.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const CODE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const sectionsOf = bytes => Object.fromEntries([...String(bytes).matchAll(/^## (.+)\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm)].map(match => [match[1], match[2].trim()]));
const scienceSections = { evidence: 'Evidence/Coverage Mapper', methods: 'Design/Methods Specialist', results: 'Results/Visuals Specialist', interpretation: 'Interpretation/Appraisal Specialist', 'scientific-reading': 'Scientific Reading Synthesizer', integration: 'Integrator' };

export { DEFAULT_CONFIGURED_INSTRUCTION_PROFILE };

function freezeSupportPrompt(name, profile, metadata) {
  const bytes = readFileSync(new URL('../../prompts/v3/' + name, import.meta.url));
  const actual = { profile, sha256: sha(bytes), byte_length: bytes.length };
  if (metadata && fingerprintReadingFirst(metadata) !== fingerprintReadingFirst(actual)) throw new Error('APA_CONFIGURED_SUPPORT_PROMPT_CHANGED');
  return { content: bytes.toString('utf8'), metadata: actual };
}

function configuredRoleReply(binding) {
  if (binding.role_reply_contract === undefined) return '';
  const frozen = binding.configured_setup.frozen_support?.role_reply;
  if (typeof frozen?.content !== 'string' || fingerprintReadingFirst(frozen.metadata) !== fingerprintReadingFirst(binding.role_reply_contract)
    || frozen.metadata?.profile !== 'role-reply-1.0' || sha(Buffer.from(frozen.content)) !== frozen.metadata.sha256
    || Buffer.byteLength(frozen.content) !== frozen.metadata.byte_length) throw new Error('APA_CONFIGURED_SUPPORT_PROMPT_INVALID');
  return frozen.content;
}


export function deriveConfiguredMaxCalls({ maxTotalCalls, presentationMode } = {}) {
  const editor = presentationMode === 'reading-editor';
  const result = Math.min(editor ? 8 : 6, maxTotalCalls - 6);
  if (!Number.isSafeInteger(maxTotalCalls) || result < (editor ? 4 : 3)) throw new Error('APA_CONFIGURED_CALL_BUDGET_INVALID');
  return result;
}

/** Freeze selected guidance into the binding. Disabled skills contribute no optional instructions. */
export function buildConfiguredReadingInstructions(writingSkills = {}, { instructionProfile = DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, sourceOnly = false } = {}) {
  const { sciencePrompt, readingPrompt, editor } = configuredReadingProfile(instructionProfile);
  const scienceIndexProfile = isContentCompleteReadingProfile(instructionProfile) ? REQUIRED_SCIENCE_INDEX_PROFILE : SCIENCE_INDEX_PROFILE;
  const urls = [sciencePrompt, readingPrompt, editor + '.md'].map(name => new URL('../../prompts/v3/' + name, import.meta.url));
  const buffers = urls.map(url => readFileSync(url));
  const sections = sectionsOf(buffers[1]);
  const science = sectionsOf(buffers[0]);
  sections['Reading Editor'] = buffers[2].toString('utf8').trim();
  if (sourceOnly) {
    const languagePrompt = freezeSupportPrompt(SOURCE_ONLY_LANGUAGE_HANDOFF + '.md', SOURCE_ONLY_LANGUAGE_HANDOFF);
    const instructions = sectionsOf(languagePrompt.content);
    const replacements = new Map([
      ["label:{en,'zh-CN'}", 'label:{[source_language]:string}'],
      ['concise bilingual labels', 'concise original-language labels'],
      ['ordered bilingual module labels', 'ordered original-language module labels'],
      ['new filenames use the clear Chinese canonical name', 'the renderer names new shared files using the final accepted Chinese title'],
      ['in both languages. Supply an empty', 'in the paper’s original language. Supply an empty'],
      ['the bilingual labels of modules, visuals and knowledge nodes', 'the original-language catalogue text'],
      ['<nativePath> <progressPath>`', '<nativePath> <progressPath> <contextPath>`'],
      ['Translate remaining_sections and remaining_knowledge;', 'Translate remaining_sections, remaining_knowledge and remaining_presentation_text;'],
    ]);
    const adapt = section => [...replacements].reduce((value, [oldText, newText]) => value.replaceAll(oldText, newText), section);
    for (const [key, value] of Object.entries(science)) science[key] = adapt(value);
    for (const [key, value] of Object.entries(sections)) sections[key] = adapt(value);
    science['Common scientific contract'] += '\n\n' + instructions['Science and Writer'];
    for (const key of ['English Writer', 'Chinese Writer', 'Scientific Enrichment']) {
      sections[key] += '\n\n' + instructions['Science and Writer'];
    }
    sections.Translation += '\n\n' + instructions.Translation;
    for (const key of ['Reading Editor', 'Overall Verifier']) sections[key] += '\n\n' + instructions['Editor and Verifier'];
    const url = new URL('../../prompts/v3/' + SOURCE_ONLY_LANGUAGE_HANDOFF + '.md', import.meta.url);
    urls.push(url);
    buffers.push(readFileSync(url));
  }
  const writingInstructions = Object.fromEntries(['en', 'zh-CN'].map(language => [language, Object.entries(writingSkills)
    .filter(([key]) => key !== (language === 'en' ? 'humanizer-zh' : 'humanizer'))
    .map(([key, guide]) => 'Selected optional writing guidance: ' + key + '\n' + JSON.stringify({ path: guide.path, sha256: sha(Buffer.from(guide.content)) })
      + '\nApply only guidance relevant to this language and the assigned article module, within the existing APA output contract. Do not run skill workflows, commands, extra roles or review loops.\n' + guide.content).join('\n\n')]));
  return { instruction_profile: instructionProfile,
    ...(sourceOnly ? { language_handoff: SOURCE_ONLY_LANGUAGE_HANDOFF } : {}),
    ...(isMethodsFirstReadingProfile(instructionProfile) ? { expanded_method_index: true, staged_research_map: true } : {}),
    frozen_support: { science_index: freezeSupportPrompt(scienceIndexProfile + '.md', scienceIndexProfile), role_reply: freezeSupportPrompt('role-reply-1.0.md', 'role-reply-1.0', getRoleReplyContract()) }, prompt_files: urls.map((url, index) => ({ path: fileURLToPath(url), sha256: sha(buffers[index]), byte_length: buffers[index].length })),
    sections, science_sections: science, writing_instructions: writingInstructions,
    writing_guides: Object.fromEntries(Object.entries(writingSkills).map(([key, guide]) => [key, { path: guide.path, sha256: sha(Buffer.from(guide.content)), byte_length: Buffer.byteLength(guide.content) }])) };
}

/** Required entry for NEW configured readings. Reopening a run uses its owned binding, never this factory. */
export function prepareConfiguredReading({ repoRoot, mainSession, sessionContext, hostProfile, supportedModelPairs, instructionProfile = DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, ...options } = {}, runtimeBinding, continuation) {
  const creating = !hasReadingSessionContinuation(continuation, { runId: options.runId, instructionProfile, repoRoot });
  const { editor } = configuredReadingProfile(instructionProfile, { creating });
  if (sessionContext !== undefined) {
    if (!sessionContext || typeof sessionContext !== 'object' || Array.isArray(sessionContext)
      || sessionContext.effort !== undefined && sessionContext.reasoning_effort !== undefined && sessionContext.effort !== sessionContext.reasoning_effort) throw new Error('APA_CONFIGURED_SESSION_CONTEXT_INVALID');
    const effort = sessionContext.effort ?? sessionContext.reasoning_effort;
    const derived = { model: sessionContext.model, ...(effort === undefined ? {} : { reasoning_effort: effort }) };
    if (mainSession !== undefined && (mainSession?.model !== derived.model || mainSession?.reasoning_effort !== derived.reasoning_effort)) throw new Error('APA_CONFIGURED_MAIN_SESSION_MISMATCH');
    mainSession = derived;
  }
  const loaded = inspectApaConfig({ repoRoot });
  if (!loaded.exists) throw new Error('APA_LOCAL_CONFIG_REQUIRED');
  const frozenPolicy = readingSessionFrozenRolePolicy(continuation);
  const resolvedConfig = resolveApaConfig({ config: loaded.config, repoRoot, mainSession, supportedModelPairs, hostProfile,
    sourceLanguage: options.sourceLanguage, frozenRoleModels: frozenPolicy?.roles });
  if (!loaded.ready) throw new Error('APA_CONFIG_DEPENDENCIES_UNAVAILABLE: ' + loaded.dependencies.filter(item => item.status !== 'available').map(item => item.key + '=' + item.status).join(', '));
  if (!/^[a-zA-Z0-9_-]+$/.test(options.runId ?? '')) throw new Error('APA_CONFIGURED_RUN_ID_INVALID');
  if (!['en', 'zh-CN'].includes(options.sourceLanguage)) throw new Error('APA_CONFIGURED_SOURCE_LANGUAGE_REQUIRED');
  // The handoff accepts only text context; reject other shapes before any science call is spent.
  if (typeof options.scientificInput?.context !== 'string' || !options.scientificInput.context.trim()) throw new Error('READING_FIRST_CONTEXT_TEXT_REQUIRED');
  if (options.scientificInput.identity?.run_id !== options.runId
    || typeof options.authorizationId !== 'string' || !options.authorizationId.trim()) throw new Error('READING_FIRST_CONTROL_INVALID');
  const paths = { runRoot: join(resolvedConfig.paths.runs, options.runId), parseRoot: join(resolvedConfig.paths.parse, options.runId), candidateRoot: join(resolvedConfig.paths.candidates, options.runId) };
  const intake = readingSessionIntake(continuation);
  if (intake) paths.parseRoot = intake.parseRoot;
  const parserOptions = { runtimeHome: resolvedConfig.parser.runtime_home,
    python: resolvedConfig.parser.python ?? join(resolvedConfig.parser.runtime_home, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    configPath: resolvedConfig.parser.config_path ?? join(resolvedConfig.parser.runtime_home, 'config.yaml') };
  const derivedMaxCalls = options.maxCalls === undefined
    ? deriveConfiguredMaxCalls({ maxTotalCalls: options.maxTotalCalls, presentationMode: resolvedConfig.reading.presentation_mode }) : undefined;
  const revisionProfile = creating ? CURRENT_REVISION_SUBMISSION : readingSessionFrozenRevisionProfile(continuation);
  const evalRetention = creating ? evalRetentionPolicy(repoRoot) : validatedEvalPolicy(readingSessionFrozenEvalRetention(continuation));
  const configuredSetup = { ...(intake ? { intake_profile: intake.profile } : {}), ...(derivedMaxCalls === undefined ? {} : { budget_derivation: { method: 'min-profile-cap-total-minus-six', max_calls: derivedMaxCalls, max_total_calls: options.maxTotalCalls } }), schema_version: 'apa-configured-reading-1.0', config_fingerprint: loaded.fingerprint, paths, parser: parserOptions,
    knowledge_registry: { policy: 'current-shared-nodes-1.0', vault_root: resolve(repoRoot) },
    dispatch_message_profile: INSTRUCTION_PATH_DISPATCH_PROFILE,
    ...(evalRetention ? { eval_retention: evalRetention } : {}),
    ...(isContentCompleteReadingProfile(instructionProfile) && supportsRevisionSubmission(revisionProfile)
      ? { revision_submission_profile: revisionProfile } : {}),
    role_model_policy: createConfiguredApaRoleModelPolicy(mainSession, resolvedConfig.roles),
    ...buildConfiguredReadingInstructions(resolvedConfig.writingSkills, { instructionProfile,
      sourceOnly: creating && isContentCompleteReadingProfile(instructionProfile)
        || readingSessionFrozenLanguageHandoff(continuation) === SOURCE_ONLY_LANGUAGE_HANDOFF }) };
  if (intake && supportsStrictRevision(configuredSetup.revision_submission_profile)) {
    // The intake has just verified these exact source inventories. Keep the content lists bound across restarts.
    configuredSetup.review_parser_files = options.scientificInput.sources.map(({id})=>{
      const path=ownedPath(paths.parseRoot,join(id,'content_list.json'));
      const stat=lstatSync(path);
      if (!stat.isFile() || stat.nlink!==1 || realpathSync(path)!==path) throw new Error('READING_PREPARSE_RECEIPT_MISMATCH');
      const bytes=readFileSync(path);
      return {source_id:id,path,sha256:sha(bytes),byte_length:bytes.length};
    });
  }
  configuredSetup.results_resources = structuredClone(options.resultsResources ?? {
    output_root: 'resources/results',
    manifest_task: { task_id: 'results-resources', artifact_id: 'results-resources', artifact_path: 'science/results-resources.json', native_path: 'native/results-resources.json', revision: '1', owner_actor_id: 'results', role: 'results' },
  });
  configuredSetup.results_resources.python = parserOptions.python;
  configuredSetup.results_resources.figures_dir = 'Figures/' + options.runId + '/';
  if (options.externalApiAuthorization !== undefined) {
    if (!validExternalApiBudget(options.externalApiAuthorization)) throw new Error('HOST_EXTERNAL_API_AUTHORIZATION_INVALID');
    configuredSetup.external_api_authorization = structuredClone(options.externalApiAuthorization);
  }
  if (options.hostApiAuthorization !== undefined) {
    if (!validHostApiAuthorization(options.hostApiAuthorization)) throw new Error('HOST_ROLE_API_AUTHORIZATION_INVALID');
    configuredSetup.host_api_authorization = structuredClone(options.hostApiAuthorization);
  }
  // The language other than the paper's original is translated from the accepted source draft; its tasks run as the translation role.
  const translationKeys = options.sourceLanguage === 'en' ? ['zh-CN', 'zh-CN-r2'] : ['en', 'en-r2'];
  // A caller-supplied role for these keys must already be translation; anything else is a conflict, not something to overwrite.
  if (Object.entries(options.taskBindings ?? {}).some(([key, task]) => translationKeys.includes(key) && task?.role !== undefined && task.role !== 'translation')) throw new Error('READING_FIRST_TRANSLATION_ROLE_REQUIRED');
  const taskBindings = options.taskBindings && Object.fromEntries(Object.entries(options.taskBindings).map(([key, task]) => [key, translationKeys.includes(key) ? { ...task, role: 'translation' } : task]));
  const sourceOptions = readingSessionSourcePreparation(continuation);
  const sourceAccess = sourceOptions.sourceAccess === undefined ? READ_ONLY_SOURCE_ACCESS : sourceOptions.sourceAccess;
  const { scientificInput, source_locations, raw_source_matches } = prepareReadingSources({
    repoRoot, scientificInput: options.scientificInput, sourceMatchMetadata: options.sourceMatchMetadata, ...sourceOptions, sourceAccess,
  });
  configuredSetup.source_policy = CLIPPINGS_SOURCE_POLICY;
  configuredSetup.source_locations = source_locations;
  if (sourceAccess === READ_ONLY_SOURCE_ACCESS) {
    configuredSetup.source_access = sourceAccess;
    for (const outputPath of Object.values(paths)) {
      assertReadingSourceOutputPath(outputPath, source_locations, { tree: true, vaultRoot: repoRoot });
    }
  }
  if (runtimeBinding && (resolve(runtimeBinding.repo_root) !== CODE_ROOT || inspectReadingRuntime({ manifest: runtimeBinding, repoRoot, runRoot: paths.runRoot }).status !== 'current')) {
    throw new Error('READING_SESSION_RUNTIME_SNAPSHOT_INVALID');
  }
  configuredSetup.runtime_binding = runtimeBinding ?? prepareReadingRuntimeSnapshot({ repoRoot, codeRoot: CODE_ROOT, runRoot: paths.runRoot, runId: options.runId });
  const runControl = createReadingFirstRunControl({ ...options, scientificInput, ...(derivedMaxCalls === undefined ? {} : { maxCalls: derivedMaxCalls }), ...(taskBindings ? { taskBindings } : {}), ...(loaded.config.host ? { host: loaded.config.host } : {}), mainSession, configuredSetup, writingMode: 'source-translation',
    compactionPolicy: COMPACTION_POLICY,
    roleReplyContract: options.roleReplyContract === undefined ? getRoleReplyContract() : options.roleReplyContract,
    presentationProfile: editor,
    firstWritingLanguage: options.sourceLanguage, presentationMode: resolvedConfig.reading.presentation_mode,
    handoffProfile: isContentCompleteReadingProfile(instructionProfile) ? REQUIRED_SCIENCE_INDEX_PROFILE : SCIENCE_INDEX_PROFILE });
  return freeze({ resolvedConfig, scientificInput, raw_source_matches, configurationFingerprint: loaded.fingerprint, paths, parserOptions, runControl });
}

function ownedPath(root, path) {
  const target = resolve(root, path), suffix = relative(root, target);
  if (isAbsolute(path) || !suffix || suffix.startsWith('..') || isAbsolute(suffix)) throw new Error('APA_CONFIGURED_OUTPUT_OUTSIDE_RUN');
  return target;
}

export function configuredScienceVisualAssignment(prepared, sourceIds) {
  return assignOpenCodeGoVisualSources(prepared.scientificInput.sources, sourceIds,
    prepared.runControl.reading_first_binding.configured_setup.parser.python);
}

/** Emits the existing runner's approved host action with the resolved science model and role contract. */
export function createConfiguredScienceRequest({ prepared, role, task, dispatchContext, payload = {} } = {}) {
  if (!scienceSections[role]) throw new Error('APA_CONFIGURED_SCIENCE_ROLE_INVALID');
  const binding = prepared.runControl.reading_first_binding, source = prepared.scientificInput?.sources?.[0] ?? payload.sources?.[0];
  if (!source) throw new Error('APA_CONFIGURED_SCIENCE_SOURCE_REQUIRED');
  const model = resolveApaRoleModel(role, binding.role_model_policy.main_session, binding.role_model_policy);
  const hostApiAuthorization = configuredHostApiAuthorization(binding, role, model);
  const visualAssignment = model.external_api && (role === 'evidence' || role === 'methods')
    ? configuredScienceVisualAssignment(prepared, payload.external_api_visual_source_ids) : undefined;
  const parserFiles = payload.external_api_parser_files ?? [];
  if (model.external_api && (!Array.isArray(parserFiles) || role === 'evidence' && !parserFiles.length)) {
    throw new Error('APA_EXTERNAL_API_ASSIGN_PARSER_TEXT_REQUIRED');
  }
  const readPaths = model.external_api ? [
    ...(payload.committed_knowledge_registry ? [payload.knowledge_catalog?.reference ? {
      ...payload.knowledge_catalog.reference, path: ownedPath(prepared.paths.runRoot, payload.committed_knowledge_registry),
    } : ownedPath(prepared.paths.runRoot, payload.committed_knowledge_registry)] : []),
    ...parserFiles.map(path => {
      const absolute = ownedPath(prepared.paths.parseRoot, path), stat = lstatSync(absolute);
      if (!stat.isFile() || !/\.(?:txt|md|json|jsonl|csv|tsv|html)$/i.test(absolute)) throw new Error('APA_EXTERNAL_API_PARSER_TEXT_INVALID');
      const bytes = readFileSync(absolute);
      return { path: absolute, sha256: sha(bytes), byte_length: bytes.length };
    }),
    ...Object.values(payload.upstream ?? {}).map(row => ({ path: ownedPath(row.artifact_root ?? prepared.paths.runRoot, row.receipt.path),
      sha256: row.receipt.sha256, byte_length: row.receipt.byte_length })),
  ] : [];
  const dispatchMessageProfile = binding.configured_setup.dispatch_message_profile;
  if (dispatchMessageProfile === INSTRUCTION_PATH_DISPATCH_PROFILE
    && (typeof task?.instruction_path !== 'string' || !task.instruction_path.trim())) throw new Error('APA_CONFIGURED_INSTRUCTION_PATH_REQUIRED');
  const reply = configuredRoleReply(binding);
  const sections = binding.configured_setup.science_sections;
  const outputPath = ownedPath(prepared.paths.runRoot, task.native_path);
  const sourceLocations = binding.configured_setup.source_locations;
  const revisionProfile = binding.configured_setup.revision_submission_profile;
  if (supportsScopedRevision(revisionProfile)) payload = { ...payload, revision_submission_profile: revisionProfile };
  const requestPayload = sourceLocations ? { ...payload, sources: prepared.scientificInput.sources,
    source_locations: sourceLocations.map(({ source_id, vault_path }) => ({ source_id, vault_path })) } : payload;
  assertHostApiMaterialScope(hostApiAuthorization, binding, requestPayload);
  const locationInstructions = sourceLocations ? [
    'Read the frozen absolute source paths in sources. In the presentation, use source_locations.vault_path for source_pdf, sources[].path, and visuals[].source_path when present.',
  ] : [];
  const sourceLanguage = sourceOnlyLanguage(binding);
  const context = prepared.scientificInput?.context;
  let roleInstructions = sections[scienceSections[role]];
  if (role === 'results' && supportsRevisionSubmission(binding.configured_setup.revision_submission_profile)
    && (binding.host?.name === 'opencode' || model.external_api)) {
    const resourceInstructions = model.external_api
      ? 'Use the assigned inspect_assigned_visual, produce_results_resources and finalize_results_resources operations. Copy the returned resource_manifest into the Results output.'
      : 'Use apa_reading_role read-page to inspect an authorized PDF and render-regions to produce its registered PNG resources. Inspect the resulting files. Collect their returned resource entries in the assigned native manifest using write-output, then copy the returned resource_manifest into the Results JSON. Preserve parent identity, locator, panel context and exact file fingerprints. When the host cannot extract a specific resource format, identify the format and the resulting limitation.';
    roleInstructions = roleInstructions.replace(/^\*\*Resource production:\*\*[^\n]*/m, '**Resource production:** ' + resourceInstructions);
  }
  let message = [sections['Common scientific contract'], roleInstructions,
    ...(reply ? [reply] : []), ...locationInstructions,
    ...(requestPayload.knowledge_catalog ? [
      'The frozen knowledge_catalog reference identifies a registered cross-directory index. If the catalogue is empty, partial or unavailable, preserve its status and reason when qualifying decisions. For an OpenCode role use apa_reading_role search-knowledge with query, then read-knowledge using registered_path and content_sha256 as sha256. Carry that same sha256 across pages. On other routes read the assigned committed_knowledge_registry index and use its source references and bilingual definition summaries. Do not invent a match or access an unassigned file.',
      ...(role === 'integration' ? ['Return knowledge_handoff for the chosen proposals. Each entry is {proposal_id,disposition,knowledge_ids,compared_paths,target_paths,reason,section_ids,visual_ids}. Use dispositions reuse, split-reuse, separate-application, related-independent, new or unresolved. Each knowledge ID in presentation.knowledge must be mapped. For reuse and split-reuse use the selected registered canonical_key for each final entry and keep paper-specific examples in the stated paper locations. A paper-only proposal may use no shared IDs. Preserve stage and panel identity, and explain applicability and independent boundaries in reason.'] : []),
    ] : []),
    ...(supportsRevisionSubmission(binding.configured_setup.revision_submission_profile) ? [
      'Frozen submission profile: ' + revisionProfile + '.',
      ...(supportsScopedRevision(revisionProfile) && binding.host?.name === 'opencode' && !model.external_api
        ? ['Run apa_reading_role check-output on your current draft before returning. Correct any reported fields in this task.'] : []),
      ...(role === 'results' && binding.host?.name === 'opencode' && !model.external_api ? [
        'Use apa_reading_role result-module-status, submit-result-module (module_id, base_revision, content JSON), and assemble-results (base_revision and the non-module fields as content). For a split or merge first register the envelope including result_module_mapping via assemble-results; an incomplete collection retains that envelope. For a dense panel use read-page with the authorized source, physical page, bbox in PDF points and dpi from 72 to 600.',
      ] : []),
    ] : []), ...(sourceLanguage ? ['Original paper language: ' + sourceLanguage] : []),
    ...(context ? ['Approved reading context and task scope:\n' + context] : []),
    JSON.stringify(sourceLanguage ? { ...requestPayload, source_language: sourceLanguage } : requestPayload), 'Write only the assigned complete JSON to: ' + outputPath].join('\n\n');
  let instructionFile;
  if (task.instruction_path) {
    const path = ownedPath(prepared.paths.runRoot, task.instruction_path);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, message, { flag: 'wx' });
      try { linkSync(temporary, path); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!readFileSync(path).equals(Buffer.from(message))) throw new Error('APA_CONFIGURED_INSTRUCTION_CONFLICT');
      }
    } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    instructionFile = { path, sha256: sha(Buffer.from(message)), byte_length: Buffer.byteLength(message) };
    message = dispatchMessageProfile === INSTRUCTION_PATH_DISPATCH_PROFILE ? path
      : 'Read the complete instruction file: ' + path + '\nVerify SHA-256 before following it: ' + instructionFile.sha256 + '\nWrite only to: ' + outputPath;
  }
  const configuration = { profile: 'reading-first-1.0', config_fingerprint: prepared.configurationFingerprint, role, ...(binding.role_reply_contract ? { role_reply_contract: structuredClone(binding.role_reply_contract) } : {}), ...(instructionFile ? { instruction_file: instructionFile } : {}) };
  if (hostApiAuthorization) configuration.host_api_authorization = structuredClone(hostApiAuthorization);
  if (model.external_api && role === 'results' && payload.results_resources) {
    configuration.external_results = structuredClone(payload.results_resources);
  }
  if (visualAssignment) configuration.external_visual = visualAssignment;
  if (instructionFile && dispatchMessageProfile !== undefined) configuration.dispatch_message_profile = dispatchMessageProfile;
  const externalDispatch = model.external_api ? createExternalApiDispatch({ model, role, message, outputPath,
    configuration, budget: binding.configured_setup.external_api_authorization, readPaths }) : null;
  const packet = { workflow_profile: 'reading-first-1.0', run_id: prepared.runControl.run_id, user_approval_id: binding.authorization_id,
    intended_evidence_tier: 'local_dispatch', source, instruction_fingerprint: sha(Buffer.from(message)), configuration_fingerprint: fingerprintReadingFirst(configuration),
    allowed_output_root: prepared.paths.runRoot, ...(externalDispatch ?? { backend: { identity: 'current-collaboration', version: 'native-collaboration', runtime_configuration_version: 'reading-first-1.0', configuration },
    endpoint: { value: 'current-session', egress: 'approved', retention: 'approved' }, host_action_scope: binding.host
      ? { action: binding.host.dispatch.tool, dispatch: structuredClone(binding.host.dispatch), role, output_path: outputPath,
        arguments: buildHostDispatchArguments(binding.host.dispatch, { taskName: task.task_name, message, model, hostApiAuthorization }), result_bindings: { agent_id: structuredClone(binding.host.dispatch.result_handle ?? null) }, permitted_result_fields: ['raw_result_text', 'agent_id'] }
      : { action: 'collaboration.spawn_agent', role, output_path: outputPath,
        arguments: { task_name: task.task_name, message, ...model, fork_turns: 'none' }, result_bindings: { agent_id: binding.host_result_agent_id_path }, permitted_result_fields: ['raw_result_text', 'agent_id'] } }),
    role_model_policy: binding.role_model_policy, expected_resource_fields: ['elapsed_ms'], requested_model: model.model, observed_model: 'unknown',
    estimate: { value: 1, unit: 'tool_calls' }, approved_budget_cap: { value: 1, unit: 'tool_calls' }, retry_allowance: 0 };
  const emittedStep = emitApprovedRunStep({ packet, run: { run_id: packet.run_id }, dispatchContext, approvedBudget: packet.approved_budget_cap, retryPolicy: { max_retries: 0 } });
  return freeze({ packet, emittedStep, ...(instructionFile ? { instruction_file: instructionFile } : {}) });
}

/** Return only the approved, correlated spawn arguments; this does not invoke the host tool. */
export function getConfiguredReadingDispatchArguments({ prepared, request, hostTransfer } = {}) {
  validateConfiguredReadingDispatch({ prepared, request, hostTransfer });
  return structuredClone(request.emittedStep.arguments);
}

/** Validate stored actions during recovery without authorizing a new host dispatch. */
export function validateConfiguredReadingDispatch({ prepared, request, hostTransfer } = {}) {
  const binding = prepared?.runControl?.reading_first_binding, packet = request?.packet, step = request?.emittedStep;
  const host = hostTransfer?.host ?? binding?.host;
  const policy = hostTransfer?.role_model_policy ?? binding?.role_model_policy;
  const role = packet?.host_action_scope?.role, model = policy?.roles?.[role];
  const external = model?.external_api;
  const hostApiAuthorization = model?.host_api ? configuredHostApiAuthorization(binding, role, model, host) : undefined;
  if (!binding || !packet || !step || packet.run_id !== prepared.runControl.run_id
    || packet.user_approval_id !== binding.authorization_id || packet.workflow_profile !== binding.profile
    || packet.allowed_output_root !== prepared.paths.runRoot
    || packet.backend?.configuration?.config_fingerprint !== undefined && packet.backend.configuration.config_fingerprint !== prepared.configurationFingerprint
    || packet.backend?.configuration?.host_transfer_authorization_id !== hostTransfer?.authorization.authorization_id
    || fingerprintReadingFirst(packet.role_model_policy) !== fingerprintReadingFirst(policy)
    || packet.host_action_scope?.action !== (external ? OPENCODE_GO_ACTION : host?.dispatch.tool ?? 'collaboration.spawn_agent')
    || fingerprintReadingFirst(packet.host_action_scope?.dispatch ?? null) !== fingerprintReadingFirst((external ? null : host?.dispatch) ?? null)
    || fingerprintReadingFirst(packet.backend?.configuration?.host_api_authorization ?? null) !== fingerprintReadingFirst(hostApiAuthorization ?? null)
    || external && fingerprintReadingFirst(packet.host_action_scope.arguments.execution) !== fingerprintReadingFirst(binding.configured_setup?.external_api_authorization)) throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH');
  configuredRoleReply(binding);
  if (fingerprintReadingFirst(packet.backend?.configuration?.role_reply_contract ?? null) !== fingerprintReadingFirst(binding.role_reply_contract ?? null)) throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH');
  let expected;
  try { expected = emitApprovedRunStep({ packet, run: { run_id: prepared.runControl.run_id }, dispatchContext: {},
    approvedBudget: packet.approved_budget_cap, retryPolicy: { max_retries: packet.retry_allowance } }); }
  catch { throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH'); }
  const { action_id: actualId, ...actualStep } = step;
  const { action_id: expectedId, ...expectedStep } = expected;
  if (typeof actualId !== 'string' || !actualId.trim() || !expectedId
    || fingerprintReadingFirst(actualStep) !== fingerprintReadingFirst(expectedStep)) throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH');
  const dispatchMessageProfile = binding.configured_setup?.dispatch_message_profile;
  if (request.instruction_file) {
    const file = request.instruction_file;
    let bytes;
    try { bytes = readFileSync(file.path); } catch { throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH'); }
    if (packet.backend.configuration.dispatch_message_profile !== dispatchMessageProfile
      || fingerprintReadingFirst(file) !== fingerprintReadingFirst(packet.backend.configuration.instruction_file)
      || sha(bytes) !== file.sha256 || bytes.length !== file.byte_length) throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH');
  } else if (packet.backend.configuration.instruction_file
    || dispatchMessageProfile === INSTRUCTION_PATH_DISPATCH_PROFILE) throw new Error('APA_CONFIGURED_DISPATCH_MISMATCH');
}

/** Parser packet configuration is fingerprinted by the existing approval gate. */
export function configuredMineruConfiguration(prepared) {
  return { formula: true, pipeline: 'pipeline', table: true, runtime_selection: { ...prepared.parserOptions } };
}

/** Parsing calls no model: record `requested_model: null` in the packet; historical formal names remain accepted. */
export function createConfiguredMineruPort({ prepared, repoRoot, dependencies } = {}) {
  const binding = prepared.runControl?.reading_first_binding;
  const setup = binding?.configured_setup;
  const port = createCurrentMineruBaselinePort({ vaultRoot: repoRoot, dependencies, modelFreeParser: true,
    readOnlySources: setup?.source_access === READ_ONLY_SOURCE_ACCESS ? setup.source_locations : undefined });
  return Object.freeze({ port: port.port, run(packet, options) {
    let output = prepared.paths.parseRoot, sourceId = null;
    if (setup?.intake_profile === 'reading-preparse-1.0') {
      sourceId = packet.source_id;
      const source = setup.source_locations?.find(row => row.source_id === sourceId);
      if (typeof sourceId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,95}$/u.test(sourceId) || !source
        || source.path !== packet.source?.path || source.sha256 !== packet.source?.sha256
        || source.byte_length !== packet.source?.byte_length || packet.run_id !== prepared.runControl.run_id
        || packet.user_approval_id !== binding.authorization_id) throw new Error('APA_CONFIGURED_PARSER_BINDING_MISMATCH');
      output = join(output, sourceId);
      if (packet.allowed_output_root !== output) throw new Error('APA_CONFIGURED_PARSER_BINDING_MISMATCH');
    }
    if (resolve(packet.allowed_output_root) !== output
      || fingerprintReadingFirst(packet.backend?.configuration) !== fingerprintReadingFirst(configuredMineruConfiguration(prepared))) throw new Error('APA_CONFIGURED_PARSER_BINDING_MISMATCH');
    const parsed = port.run(packet, options);
    if (!setup?.eval_retention) return parsed;
    return parsed.then(async observed => {
      try {
        const { registerEvalParserOutput } = await import('./reading-eval-outputs.mjs');
        const registration = await registerEvalParserOutput({ repoRoot, runRoot: prepared.paths.runRoot,
          runId: prepared.runControl.run_id, setup, packet, observed, sourceId });
        return Object.freeze({ ...observed, eval_output_registration: registration });
      } catch (error) {
        return Object.freeze({ ...observed, eval_output_registration: { status: 'retained', reason: error.code ?? 'parser-registration-failed' } });
      }
    });
  } });
}

/** Save and register an Obsidian candidate. */
export async function materializeConfiguredReadingCandidate({ prepared, controller, handoff, resources, onDependencyBoundary, candidateRevision = 1, reuseExisting = false, ...renderOptions } = {}) {
  const checkpoint = snapshotReadingFirstRuntime(controller);
  const current=getReadingFirstState(controller);
  if (checkpoint.control_fingerprint !== fingerprintReadingFirst(prepared.runControl.reading_first_binding)
    || checkpoint.handoff_fingerprint !== handoff?.handoff_fingerprint) throw new Error('APA_CONFIGURED_CANDIDATE_BINDING_MISMATCH');
  const setup = prepared.runControl.reading_first_binding.configured_setup;
  const policy = setup?.knowledge_registry;
  const boundRoot = setup?.paths?.candidateRoot;
  const readOnlySources = readingFirstPreviewSourceBinding(setup);
  if ((candidateRevision !== 1 || reuseExisting) && (typeof boundRoot !== 'string' || resolve(prepared.paths.candidateRoot) !== resolve(boundRoot))) throw new Error('APA_CONFIGURED_CANDIDATE_BINDING_MISMATCH');
  const maxRevision=current.review_round_limit+(checkpoint.state.user_revisions ?? []).filter(row=>!row.scientific).length;
  if (!Number.isInteger(candidateRevision) || candidateRevision < 1 || candidateRevision > maxRevision || typeof reuseExisting !== 'boolean') throw new Error('APA_CONFIGURED_CANDIDATE_REVISION_INVALID');
  const material = current.review?.issues?.filter(issue => issue.severity === 'material') ?? [];
  const rendererOnly = checkpoint.state.status === 'revision_required' && material.length > 0 && material.every(issue => issue.repair_owner === 'renderer');
  const revisionReady = current.candidate_revision===candidateRevision-1 && checkpoint.state.review && (checkpoint.state.status==='pending_review' || rendererOnly);
  const recoveringReviewed = reuseExisting && current.candidate_revision === candidateRevision && checkpoint.state.review && ['reviewing', 'reading_complete', 'completed_with_limits'].includes(checkpoint.state.status);
  if (candidateRevision > 1 && !revisionReady && !recoveringReviewed) throw new Error('APA_CONFIGURED_CANDIDATE_REVISION_INVALID');
  const candidateRoot = candidateRevision > 1 ? prepared.paths.candidateRoot + '-r' + candidateRevision : prepared.paths.candidateRoot;
  if (policy?.policy !== 'current-shared-nodes-1.0') throw Object.assign(new Error('READING_BINDING_RETIRED'), { code: 'READING_BINDING_RETIRED' });
  if (typeof policy.vault_root !== 'string' || resolve(policy.vault_root) !== policy.vault_root) throw new Error('APA_CONFIGURED_KNOWLEDGE_REGISTRY_POLICY_INVALID');
  let exists = false;
  try { lstatSync(candidateRoot); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (exists && !reuseExisting) throw Object.assign(new Error('RF_PREVIEW_OUTPUT_EXISTS'), { code: 'RF_PREVIEW_OUTPUT_EXISTS' });
  if (candidateRevision > 1 && recoveringReviewed && !exists) throw new Error('APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH');
  const scratch = join(policy.vault_root, '.tmp', 'reading-first-candidates');
  if (readOnlySources) {
    assertReadingSourceOutputPath(scratch, readOnlySources.locations, { vaultRoot: policy.vault_root });
    assertReadingSourceOutputPath(candidateRoot, readOnlySources.locations, { tree: true, vaultRoot: policy.vault_root });
  }
  mkdirSync(scratch, { recursive: true });
  const runId = prepared.runControl.run_id;
  const planKnowledge = (candidate, registry) => {
    try {
      const catalog = getReadingFirstPresentation({ controller }).knowledge ?? [];
      const planned = readPlannedReadingFirstKnowledge({ repoRoot: policy.vault_root, excludeRunId: runId });
      const matches = matchPlannedReadingFirstKnowledge(catalog, planned);
      const own = recordPlannedReadingFirstKnowledge({ repoRoot: policy.vault_root, runId, catalog, supportNotes: candidate.supportNotes ?? [], registry, matches });
      return { ...own, matches };
    } catch (error) {
      // Advisory names never affect candidate bytes or committed reuse authority.
      return { status: 'unavailable', diagnostic: error.code ?? 'RF_KNOWLEDGE_PLAN_INVALID' };
    }
  };
  const registerPreview = (root, inventory, kind) => {
    if (prepared.runControl.reading_first_binding.configured_setup.runtime_binding?.profile !== 'reading-runtime-snapshot-1.0') return;
    return registerReadingRuntimeCleanupFiles({ repoRoot: policy.vault_root, runId, runRoot: prepared.paths.runRoot,
      directories: [root], files: inventory.map(row => ({ ...row, path: join(root, row.path), sha256: 'sha256:' + row.sha256, kind })) });
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const trusted = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: policy.vault_root, policy: policy.policy });
      if (attempt === 1 && renderOptions.knowledgeRegistry !== undefined) {
        const supplied = renderOptions.knowledgeRegistry, byPath = new Map(trusted.map(row => [row.path, row]));
        if (!Array.isArray(supplied) || new Set(supplied.map(row => row?.path)).size !== supplied.length
          || supplied.some(row => !byPath.has(row?.path) || fingerprintReadingFirst(row) !== fingerprintReadingFirst(byPath.get(row.path)))) throw new Error('APA_CONFIGURED_KNOWLEDGE_REGISTRY_MISMATCH');
      }
      const options = { ...renderOptions, knowledgeRegistry: trusted };
      const candidate = renderReadingFirstNotes({ controller, ...options });
      const stage = join(scratch, 'candidate-' + randomUUID());
      const exported = await exportReadingFirstPreview({ outputRoot: stage, identity: candidate.identity,
        views: ['en', 'zh-CN'].map(language => checkpoint.state.views[language].value), presentation: getReadingFirstPresentation({ controller }), resources,
        ...(checkpoint.state.readingEditor ? { readingEditor: checkpoint.state.readingEditor.value } : {}), ...options,
        instructionProfile: prepared.runControl.reading_first_binding.configured_setup.instruction_profile,
        expandedMethodIndex: prepared.runControl.reading_first_binding.configured_setup.expanded_method_index,
        stagedResearchMap: prepared.runControl.reading_first_binding.configured_setup.staged_research_map,
        targetRegistry: candidate.targetRegistry, noteLayout: prepared.runControl.reading_first_binding.note_layout, sourceLanguage: prepared.runControl.reading_first_binding.source_language,
        historicalKnowledge: { vaultRoot: policy.vault_root }, readOnlySources });
      await registerPreview(stage, exported.inventory, 'temporary');
      if (candidate.notes.some(note => exported.notes.find(other => other.path === note.path)?.content !== note.content)
        || (candidate.supportNotes?.length ?? 0) !== (exported.supportNotes?.length ?? 0)
        || candidate.supportNotes?.some(note => exported.supportNotes.find(other => other.path === note.path)?.content !== note.content)) throw new Error('APA_CONFIGURED_CANDIDATE_RENDER_MISMATCH');
      await onDependencyBoundary?.({ attempt, phase: 'before-finalize', stagingRoot: stage, candidate });
      const paths = (exported.manifest.knowledge_dependencies ?? []).map(row => row.path);
      assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: policy.vault_root, registry: trusted, policy: policy.policy, paths });
      if (exists) {
        try {
          const report=await inspectReadingFirstCandidate({outputRoot:candidateRoot,inventory:exported.inventory,readOnlySources});
          if (report.status!=='passed') throw Object.assign(new Error('file set, bytes or links'),{report});
          assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: policy.vault_root, registry: trusted, policy: policy.policy, paths });
        } catch (error) {
          if (error.code === 'P23_CURRENT_CHANGED') throw error;
          throw Object.assign(new Error('APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH'), { code: 'APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH', ...(error.report ? {report:error.report} : {}) });
        }
        recordReadingFirstCandidateInventory({controller,presentation:candidate,outputRoot:candidateRoot,inventory:exported.inventory,revision:candidateRevision});
        return { candidate, exported: { ...exported, outputRoot: candidateRoot }, staging_root: stage, reused: true, planned_knowledge: planKnowledge(candidate, trusted) };
      }
      if (readOnlySources) {
        const staged = await inspectReadingFirstCandidate(exported);
        if (staged.status !== 'passed') throw Object.assign(new Error('APA_CONFIGURED_CANDIDATE_STAGING_MISMATCH'), { report: staged });
        assertReadingSourceOutputPath(candidateRoot, readOnlySources.locations, { tree: true, vaultRoot: policy.vault_root });
      }
      mkdirSync(dirname(candidateRoot), { recursive: true });
      try { mkdirSync(candidateRoot); }
      catch (error) { if (error.code === 'EEXIST') throw Object.assign(new Error('RF_PREVIEW_OUTPUT_EXISTS'), { code: 'RF_PREVIEW_OUTPUT_EXISTS' }); throw error; }
      let evalOutputRegistration;
      try {
        if (readOnlySources) {
          for (const { path } of exported.inventory) {
            const destination = join(candidateRoot, path);
            assertReadingSourceOutputPath(destination, readOnlySources.locations, { vaultRoot: policy.vault_root });
            mkdirSync(dirname(destination), { recursive: true });
            copyFileSync(join(stage, path), destination, constants.COPYFILE_EXCL);
          }
        } else cpSync(stage, candidateRoot, { recursive: true, force: false, errorOnExist: true });
        await registerPreview(candidateRoot, exported.inventory, 'historical');
        await onDependencyBoundary?.({ attempt, phase: 'after-finalize', stagingRoot: stage, outputRoot: candidateRoot });
        if (readOnlySources) {
          const finalized = await inspectReadingFirstCandidate({ outputRoot: candidateRoot, inventory: exported.inventory, readOnlySources });
          if (finalized.status !== 'passed') throw Object.assign(new Error('APA_CONFIGURED_CANDIDATE_FINALIZE_MISMATCH'), { report: finalized });
        }
        assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: policy.vault_root, registry: trusted, policy: policy.policy, paths });
        if (setup.eval_retention) try {
          const { registerEvalPreviewOutput } = await import('./reading-eval-outputs.mjs');
          evalOutputRegistration = await registerEvalPreviewOutput({ repoRoot: policy.vault_root, runRoot: prepared.paths.runRoot,
            runId, setup, outputRoot: candidateRoot, revision: candidateRevision, inventory: exported.inventory });
        } catch (error) {
          evalOutputRegistration = { status: 'retained', reason: error.code ?? 'preview-registration-failed' };
        }
      } catch (error) {
        error.details = { ...error.details, owned_output_path: candidateRoot, staging_root: stage };
        throw error;
      }
      recordReadingFirstCandidateInventory({controller,presentation:candidate,outputRoot:candidateRoot,inventory:exported.inventory,revision:candidateRevision});
      return { candidate, exported: { ...exported, outputRoot: candidateRoot }, staging_root: stage,
        ...(evalOutputRegistration ? { eval_output_registration: evalOutputRegistration } : {}), planned_knowledge: planKnowledge(candidate, trusted) };
    } catch (error) {
      if (error.code !== 'P23_CURRENT_CHANGED' || attempt === 2) throw error;
      // Accepted views and their receipts remain untouched; only the candidate is re-rendered.
      try { lstatSync(candidateRoot); throw error; } catch (probe) { if (probe.code !== 'ENOENT') throw probe; }
    }
  }
}
