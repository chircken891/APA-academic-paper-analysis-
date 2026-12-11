import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { ownedFile, readJson } from './bridge-runtime.mjs';

const hash = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Check present sections only: a partial translation may legitimately omit later sections.
export async function translationLinkIssue(scope) {
  if (scope?.role !== 'translation') return null;
  const load = async path => readJson(await ownedFile(scope.runRoot, resolve(scope.runRoot, path)));
  const progress = await load(scope.task.progress_path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (progress?.profile !== 'reading-translation-progress-1.1') return null;
  const [source, draft] = await Promise.all([load(scope.task.source_view_path), load(scope.task.native_path)]);
  const originals = new Map((source.sections ?? []).map(row => [row.id, row]));
  for (const row of draft.sections ?? []) {
    const original = originals.get(row.id);
    if (!original || !Array.isArray(row.paragraphs)) continue;
    for (const entry of source.knowledge_content ?? []) {
      if (!entry.application_section_ids?.includes(row.id)) continue;
      const link = '](apa-knowledge:' + entry.id + ')';
      if (!original.paragraphs.some(text => text.includes(link)) || row.paragraphs.some(text => typeof text === 'string' && text.includes(link))) continue;
      const saved = progress.completed_sections?.[row.id];
      const locked = saved?.source_fingerprint === hash(original) && saved.translation_fingerprint === hash(row);
      return { locked, message: '译稿小节 ' + row.id + ' 遗漏原稿知识链接 apa-knowledge:' + entry.id + '。' +
        (locked ? '该段已按现有字节锁定。请报告进度清单与译稿验收的冲突。' : '请在对应译文恢复链接，再登记进度。') };
    }
  }
  return null;
}
