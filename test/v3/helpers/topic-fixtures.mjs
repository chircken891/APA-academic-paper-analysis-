import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readingFirstPublicationFixture, readingFirstPublicationAuthority, applyReadingFirstFixture } from './reading-first-publication-fixtures.mjs';
import { applyBilingualPublication, registerBilingualPublication } from '../../../scripts/v3/phase22-publication.mjs';
import { readCommittedGeneration, readCommittedReadingFirstPresentations } from '../../../scripts/v3/phase22-active-version.mjs';
import { prepareTopicSave } from '../../../scripts/v3/topic-library.mjs';
import { prepareTopicPublication } from '../../../scripts/v3/topic-publication.mjs';

/** Real original transaction authority with synthetic papers and a temporary vault only. */
export async function createTopicFixture(t, options = {}) {
  const first = await readingFirstPublicationFixture(t, { evidenceMode: options.evidenceMode });
  await applyBilingualPublication(applyReadingFirstFixture(first));
  const original = await readCommittedGeneration({ vaultRoot: first.vaultRoot });
  const shared = original.generation.shared_nodes[0];
  const second = await readingFirstPublicationFixture(t, { vaultRoot: first.vaultRoot, generation: 'topic-papers-2', evidenceMode: options.evidenceMode,
    runId: 'run_' + 'b'.repeat(32), paperId: 'pap_' + 'b'.repeat(32), title: { en: 'Other synthetic paper', 'zh-CN': '另一合成论文' },
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: shared.path, content: await readFile(join(first.vaultRoot, shared.path), 'utf8') }] });
  await applyBilingualPublication(applyReadingFirstFixture(second));
  await mkdir(join(first.vaultRoot, 'config'), { recursive: true });
  await writeFile(join(first.vaultRoot, 'config/apa.local.json'), JSON.stringify({ schema_version: 'apa-local-config-1.0', paths: { candidates: 'candidates' } }));
  return registerTopicFixture({ root: second.root, vaultRoot: first.vaultRoot, repoRoot: first.vaultRoot, papers: [first, second] }, options);
}

export async function registerTopicFixture(f, options = {}) {
  const snapshot = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const paperId = options.paperId ?? f.papers[0].paperId;
  const selected = readCommittedReadingFirstPresentations(snapshot).find(row => row.paper.paper_id === paperId);
  const source = selected.presentation.citation.sources[0];
  const operationId = options.operationId ?? 'topic-save-1';
  const adoptedSources = [{ paper_id: paperId, analysis_revision: selected.paper.analysis_revision,
    adopted_generation_id: snapshot.generation_id, source_id: source.source_id, source_sha256: source.sha256,
    source_version: source.source_version ?? null, locators: source.locators, adopted_for: ['answer paragraph 1'] }];
  const saved = await prepareTopicSave({ repoRoot: f.vaultRoot, operationId, question: 'What does the study support?',
    language: 'en', title: options.topicTitle ?? 'Synthetic topic', answer: 'The supported topiconlytoken answer explains the study and limits.',
    queryTerms: options.queryTerms ?? ['supported'], adoptedSources, expectedGenerationId: snapshot.generation_id, saveIntent: 'save' });
  const prepared = await prepareTopicPublication({ vaultRoot: f.vaultRoot, candidate: saved.candidate, operationId });
  const authority = await readingFirstPublicationAuthority({ root: f.root, vaultRoot: f.vaultRoot, runId: operationId }, prepared.plan);
  const registration = options.register === false ? null : await registerBilingualPublication({ vaultRoot: f.vaultRoot, run: operationId,
    plan: prepared.plan, sourceInputs: prepared.sourceInputs, ...authority });
  return { ...f, run: operationId, candidate: saved.candidate, saved, currentSnapshot: snapshot, ...prepared, authority, registration };
}

export async function publishTopicFixture(f, { freshProcess = false } = {}) {
  if (freshProcess) {
    const url = new URL('../../../scripts/v3/phase22-publication.mjs', import.meta.url).href;
    const code = `import {loadBilingualPublication,applyBilingualPublication} from ${JSON.stringify(url)};
      const [vaultRoot,run,anchor]=process.argv.slice(1);
      const r=await loadBilingualPublication({vaultRoot,run,trustAnchor:JSON.parse(anchor),requireApproval:true});
      console.log(JSON.stringify(await applyBilingualPublication({vaultRoot,run,plan:r.plan,control:r.control,
        approvalRecord:r.authority.approval_record.path,maintenanceWindowRecord:r.authority.maintenance_window_record.path,
        expectedReviewSha256:r.plan.hashes.review_hash,expectedOutputSha256:r.plan.hashes.output_inventory_hash})));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, f.vaultRoot, f.run, JSON.stringify(f.registration.trust_anchor)], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'committed');
  } else assert.equal((await applyBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, plan: f.plan, ...f.authority })).status, 'committed');
  return readCommittedGeneration({ vaultRoot: f.vaultRoot });
}

export async function writingProjectFixture(t) {
  const { getCurrentNote, readCurrentVaultContent } = await import('../../../scripts/v3/current-vault-content.mjs');
  const { prepareWritingProjectSave } = await import('../../../scripts/v3/writing-project.mjs');
  const f = await createTopicFixture(t);
  await publishTopicFixture(f);
  const repoRoot = f.vaultRoot, snapshot = await readCurrentVaultContent({ vaultRoot: repoRoot });
  const adoptedSources = f.candidate.source_declaration.map(row => ({ ...row, adopted_generation_id: snapshot.generation_id }));
  const paper = snapshot.generation.papers.find(p => p.paper_id === adoptedSources[0].paper_id);
  const path = paper.paths.en, note = getCurrentNote(snapshot, path);
  const citation = { paper_id: paper.paper_id, path, anchor: note.sections.find(row => row.anchor).anchor,
    sha256: 'sha256:' + createHash('sha256').update(await readFile(join(repoRoot, path))).digest('hex') };
  const evidence_ids = ['first', 'second'];
  const projectData = { evidence_records: evidence_ids.map(evidence_id => ({ evidence_id, citations: [{ ...citation }],
    polarity: 'support', strength: 'observation', allowed_statement: 'Observation.', forbidden_statement: 'Cause.', relationship: 'direct' })),
    sections: [{ section_id: 'intro', outline: 'Design', body: 'Observations.', evidence_ids }],
    citation_plan: [{ section_id: 'intro', evidence_ids }], ideas: [], discarded_ideas: [] };
  const base = { repoRoot, projectData, question: 'What was observed?', title: 'Project', language: 'en', answer: 'Observations.',
    queryTerms: ['study'], operationId: 'save-project', expectedGenerationId: snapshot.generation_id, adoptedSources, saveIntent: 'save' };
  const saved = await prepareWritingProjectSave(base);
  const prepared = await prepareTopicPublication({ vaultRoot: repoRoot, candidate: saved.candidate });
  const authority = await readingFirstPublicationAuthority({ root: f.root, vaultRoot: repoRoot, runId: base.operationId }, prepared.plan);
  await registerBilingualPublication({ vaultRoot: repoRoot, run: base.operationId, plan: prepared.plan, sourceInputs: prepared.sourceInputs, ...authority });
  const committed = await publishTopicFixture({ ...f, run: base.operationId, ...prepared, authority });
  const generationId = committed.generation_id, projectId = saved.project.project_id;
  const selectedSources = adoptedSources.map(row => ({ ...row, adopted_generation_id: generationId }));
  const inputs = { repoRoot, projectId, generationId, selectedSources, baseRevision: 1, question: 'Update the introduction.',
    mainSession: { model: 'synthetic', reasoning_effort: 'high' }, hostCapabilities: { currentSession: true } };
  return { base, inputs, paper, topicId: f.saved.topic.topic_id, projectPath: committed.generation.topics.find(row => row.project_id === projectId).path,
    output: { answer: 'Updated.', adopted_sources: selectedSources, changes: {}, project_data: projectData } };
}
