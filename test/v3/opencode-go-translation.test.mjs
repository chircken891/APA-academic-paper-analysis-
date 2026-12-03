import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openOpenCodeGoTranslation } from '../../scripts/v3/opencode-go-translation.mjs';
import { prepareTranslationInputs } from '../../scripts/v3/reading-translation-progress.mjs';

const section = { id: 'methods', module_id: 'methods', heading: '方法', paragraphs: ['第一段。', '第二段。'] };
const knowledge = { id: 'contrast', paragraphs: ['定义。'], application_section_ids: ['methods'] };
const caption = 'visuals/chart/caption';
const first = { json: JSON.stringify({ sections: [section] }) };
const final = JSON.stringify({ language: 'zh-CN', knowledge_content: [knowledge], presentation_text: { [caption]: '试验图例。' } });

function fixture(t) {
  const runRoot = mkdtempSync(join(tmpdir(), 'apa-go-translation-'));
  t.after(() => rmSync(runRoot, { recursive: true, force: true }));
  const journal = join(runRoot, '.opencode-go', 'phase21-synthetic');
  mkdirSync(journal, { recursive: true });
  const task = { task_id: 'translation', source_view_path: 'translation/source.json', translation_context_path: 'translation/context.json',
    progress_path: 'translation/progress.json', native_path: 'native/translation.json' };
  const instructionProfile = 'configured-reading-2.4';
  const { instructionPayload } = prepareTranslationInputs({
    artifactRoot: runRoot, task, runId: 'run', instructionProfile, payload: {
      language: 'zh-CN',
      source_view: { sections: [{ ...section, heading: 'Methods', paragraphs: ['First paragraph.', 'Second paragraph.'] }],
        knowledge_content: [{ ...knowledge, paragraphs: ['Definition.'] }] },
      translation_context: { presentation_text: { [caption]: 'Trial legend.' } },
    },
  });
  const outputPath = join(runRoot, task.native_path);
  const binding = { runId: 'run', taskId: task.task_id, instructionProfile, sourceViewRef: instructionPayload.source_view_ref,
    contextRef: instructionPayload.translation_context_ref, progressPath: instructionPayload.progress_path };
  return { outputPath, progressPath: binding.progressPath, binding, journal,
    open: onCheckpoint => openOpenCodeGoTranslation({ runRoot, journal, binding, outputPath, safeText: value => !value.includes('synthetic-secret'), onCheckpoint }) };
}

test('checkpoints keep independent locks and final metadata combines all remaining work', t => {
  const { open, outputPath } = fixture(t);
  const role = open();
  assert.deepEqual(role.readProgress().remaining_sections, ['methods']);
  const progress = role.checkpoint(first, '2-0');
  assert.deepEqual(progress.remaining_sections, []);
  assert.deepEqual(progress.remaining_knowledge, ['contrast']);
  assert.deepEqual(progress.remaining_presentation_text, [caption]);
  assert.throws(() => role.checkpoint({ json: JSON.stringify({ sections: [{ ...section, heading: '替换' }] }) }, '3-0'), /SEGMENT_LOCKED/);
  assert.throws(() => role.finalize('{ "language": "zh-CN" }'), /TRANSLATION_INCOMPLETE/);
  const full = role.finalize(final);
  assert.deepEqual(JSON.parse(full), { language: 'zh-CN', sections: [section], knowledge_content: [knowledge], presentation_text: { [caption]: '试验图例。' } });
  assert.equal(readFileSync(outputPath, 'utf8'), full);
  assert.deepEqual(role.readProgress().remaining_presentation_text, []);
  assert.deepEqual(open().checkpoint(first, '2-0'), progress);
  assert.equal(open().finalize(final), full);
  assert.equal(readFileSync(outputPath, 'utf8'), full);
});

for (const point of ['translation_plan_persisted', 'translation_native_written', 'translation_progress_written']) {
  test('repairs the original checkpoint after ' + point, t => {
    const { open, outputPath } = fixture(t);
    assert.throws(() => open(stage => { if (stage === point) throw new Error('interrupted'); }).checkpoint(first, '2-0'), /interrupted/);
    const recovered = open().checkpoint(first, '2-0');
    assert.deepEqual(recovered.remaining_sections, []);
    assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')).sections, [section]);
    assert.deepEqual(open().readProgress(), recovered);
  });
}

test('changing either half after interruption refuses to overwrite unexpected bytes', t => {
  const { open, outputPath, progressPath } = fixture(t);
  assert.throws(() => open(stage => { if (stage === 'translation_native_written') throw new Error('interrupted'); }).checkpoint(first, '2-0'), /interrupted/);
  writeFileSync(progressPath, '{}');
  assert.throws(() => open().checkpoint(first, '2-0'), /TRANSLATION_CHECKPOINT_CONFLICT/);
  assert.equal(readFileSync(progressPath, 'utf8'), '{}');
  assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')).sections, [section]);
});

test('excludes invalid input, unassigned IDs and credential text before writes', t => {
  const { open, outputPath, binding, journal } = fixture(t);
  assert.throws(() => open().checkpoint({ json: JSON.stringify({ sections: [{ ...section, paragraphs: ['只译一段。'] }] }) }, '2-0'), /SEGMENT_INVALID/);
  assert.throws(() => open().checkpoint({ json: JSON.stringify({ sections: [{ ...section, id: 'extra' }] }) }, '2-0'), /SEGMENT_INVALID/);
  assert.throws(() => open().checkpoint({ json: JSON.stringify({ sections: [{ ...section, heading: 'synthetic-secret' }] }) }, '2-0'), /SEGMENT_INVALID/);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(join(journal, 'translation-2-0-plan.json')), false);
  writeFileSync(binding.sourceViewRef.path, '{}');
  assert.throws(() => open(), /TRANSLATION_PROGRESS_RECONCILE/);
});
