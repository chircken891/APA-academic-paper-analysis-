import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { frozenPayload } from './roles-materials.mjs';

// Use the run's own validator. Return only identifiers to the controller.
const [modulePath, draftPath] = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, 'utf8'));
const shortId = id => typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[\u0000-\u001f]/u.test(id);
const sectionsFor = (view, id) => {
  const sections = view.knowledge_content?.find(item => item.id === id)?.application_section_ids;
  return Array.isArray(sections) ? sections.filter(shortId).slice(0, 8) : [];
};
let result;
if (modulePath === '--verify-revision') {
  const { runRoot, instruction, view } = input;
  const { payload } = await frozenPayload({ runRoot, request: { instruction_file: instruction } });
  const { validateReadingFirstWriterRevision } = await import(pathToFileURL(draftPath));
  try { result = { changed_fields: validateReadingFirstWriterRevision({ payload, view }) }; }
  catch (error) {
    if (!shortId(error.code)) throw error;
    result = { code: error.code, ...error.details,
      ...(shortId(error.knowledge_id) ? { knowledge_id: error.knowledge_id, section_ids: sectionsFor(view, error.knowledge_id) } : {}) };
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
process.stdout.write(JSON.stringify(result));
