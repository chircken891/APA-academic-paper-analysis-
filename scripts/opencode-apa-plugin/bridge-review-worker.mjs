import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { supportsStrictRevision } from './revision-contracts.mjs';

const [mode, root, runRoot, run] = process.argv.slice(2);
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };

function page(values, args, { defaultLimit, maxLimit }) {
  const offset = args.offset ?? 1;
  const limit = args.limit ?? defaultLimit;
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    fail('APA_ROLE_KNOWLEDGE_PAGE_INVALID', { offset, limit, max_limit: maxLimit });
  }
  const start = offset - 1;
  if (start && start >= values.length) fail('APA_ROLE_KNOWLEDGE_PAGE_INVALID', { offset, count: values.length });
  return { values: values.slice(start, start + limit), offset, count: values.length,
    next_offset: start + limit < values.length ? offset + limit : null };
}

async function comparisonRows(scope, assertFile) {
  const ref = scope.knowledgeComparisons;
  const path = resolve(scope.runRoot, ref.path), rel = relative(scope.runRoot, path);
  if (!rel.startsWith('review-inputs' + sep) || isAbsolute(rel) || !(await lstat(path)).isFile()
    || await realpath(path) !== path) fail('APA_ROLE_KNOWLEDGE_COMPARISONS_DENIED');
  await assertFile('read', path);
  const bytes = await readFile(path);
  if (sha(bytes) !== ref.sha256 || bytes.length !== ref.byte_length) fail('APA_ROLE_KNOWLEDGE_COMPARISONS_CHANGED', { path });
  const rows = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(rows)) fail('APA_ROLE_KNOWLEDGE_COMPARISONS_INVALID');
  return rows;
}

/** Read only the role's pinned catalogue and comparison report. Paths in tool arguments are lookup keys. */
export async function runKnowledgeRoleTool(scope, operation, args, assertFile) {
  if (operation === 'compare-knowledge') {
    if (scope.role !== 'independent-verifier' || !scope.knowledgeComparisons) fail('APA_ROLE_KNOWLEDGE_COMPARISONS_DENIED');
    const { sha256 } = scope.knowledgeComparisons;
    if (args.offset > 1 && args.sha256 !== sha256 || args.sha256 && args.sha256 !== sha256) fail('APA_ROLE_KNOWLEDGE_VERSION_REQUIRED', { expected_sha256: sha256 });
    const all = await comparisonRows(scope, assertFile);
    if (typeof args.knowledge_id !== 'string' || !args.knowledge_id) fail('APA_ROLE_KNOWLEDGE_ID_REQUIRED');
    const matches = all.filter(row => row.knowledge_id === args.knowledge_id);
    const { values, ...pagination } = page(matches, args, { defaultLimit: 2, maxLimit: 4 });
    const excerpt = values => values.map(value => [...value].slice(0, 270).join(''));
    return { status: matches.length ? 'available' : 'no-match', knowledge_id: args.knowledge_id, sha256, ...pagination,
      comparisons: values.map(row => ({ ...row, candidate_definition: excerpt(row.candidate_definition),
        registered_definition: excerpt(row.registered_definition) })) };
  }
  if (!['methods', 'results', 'integration', 'independent-verifier'].includes(scope.role) || !scope.knowledgeCatalog) {
    fail('APA_ROLE_KNOWLEDGE_CATALOG_DENIED');
  }
  const { readReadingKnowledgeCatalog, searchReadingKnowledgeCatalog, readReadingKnowledgeCatalogEntry } = await import(
    pathToFileURL(join(scope.codeRoot, 'scripts', 'v3', 'reading-first-knowledge-registry.mjs')).href);
  const descriptor = scope.knowledgeCatalog;
  if (descriptor.reference?.path !== 'control/knowledge/committed.json') fail('APA_ROLE_KNOWLEDGE_CATALOG_DENIED');
  await assertFile('read', resolve(scope.runRoot, descriptor.reference.path));
  const catalog = await readReadingKnowledgeCatalog({ runRoot: scope.runRoot, runId: scope.runId, descriptor });
  if (operation === 'search-knowledge') {
    const { sha256 } = descriptor.reference;
    if (args.offset > 1 && args.sha256 !== sha256 || args.sha256 && args.sha256 !== sha256) fail('APA_ROLE_KNOWLEDGE_VERSION_REQUIRED', { expected_sha256: sha256 });
    const rows = ['available', 'partial'].includes(catalog.status) ? searchReadingKnowledgeCatalog(catalog, args.query) : [];
    const { values, ...pagination } = page(rows, args, { defaultLimit: 3, maxLimit: 6 });
    return { status: rows.length ? 'available' : catalog.status === 'available' ? 'no-match' : catalog.status,
      catalog_status: catalog.status, generation_id: catalog.generation_id, ...(catalog.reason ? { reason: catalog.reason } : {}), sha256, ...pagination,
      entries: values.map(({ definitions_by_language, ...row }) => ({ ...row, definitions_by_language: Object.fromEntries(
        Object.entries(definitions_by_language ?? {}).map(([language, value]) => [language, [...value].slice(0, 210).join('')])) })) };
  }
  if (operation !== 'read-knowledge') fail('APA_ROLE_KNOWLEDGE_OPERATION_INVALID');
  const listing = args.query === 'paper-applications';
  const applicationPath = args.application_path;
  if (listing || applicationPath !== undefined || args.application_sha256 !== undefined) {
    if (scope.role !== 'independent-verifier' || !supportsStrictRevision(scope.revisionProfile)) {
      fail('APA_ROLE_KNOWLEDGE_APPLICATIONS_DENIED');
    }
    if (listing && applicationPath !== undefined || !listing && typeof applicationPath !== 'string') {
      fail('APA_ROLE_KNOWLEDGE_APPLICATION_REQUEST_INVALID');
    }
  }
  if (listing) {
    const { applications, ...result } = await readReadingKnowledgeCatalogEntry({
      vaultRoot: scope.vaultRoot, catalog, path: args.registered_path, expectedSha256: args.sha256, includePaperApplications: true,
    });
    if ((args.offset > 1 || args.application_sha256 !== undefined) && args.application_sha256 !== result.applications_sha256) {
      fail('APA_ROLE_KNOWLEDGE_VERSION_REQUIRED', { expected_sha256: result.applications_sha256 });
    }
    const { values, ...pagination } = page(applications, args, { defaultLimit: 5, maxLimit: 12 });
    return { status: applications.length ? 'available' : Object.keys(result.withheld).length ? 'unavailable' : 'no-match',
      ...result, ...pagination, applications: values };
  }
  const { content, ...entry } = await readReadingKnowledgeCatalogEntry({
    vaultRoot: scope.vaultRoot, catalog, path: args.registered_path, expectedSha256: args.sha256, applicationPath,
    expectedApplicationSha256: args.application_sha256,
  });
  const { values, ...pagination } = page([...content], args, { defaultLimit: 3500, maxLimit: 4600 });
  return { status: pagination.next_offset === null ? 'complete' : 'partial', ...entry, ...pagination, text: values.join('') };
}

async function main() {
  const workflow = file => import(pathToFileURL(join(root, 'scripts', 'v3', file)).href);
  if (mode === 'publication-reply') {
    const { isSingleReadingFirstPublicationReply } = await workflow('reading-first-publish.mjs');
    return { valid: isSingleReadingFirstPublicationReply(runRoot) };
  }
  if (mode === 'knowledge-catalog') {
    const { readSavedReadingKnowledgeCatalogDescriptor, readReadingKnowledgeCatalog, searchReadingKnowledgeCatalog } = await workflow('reading-first-knowledge-registry.mjs');
    const descriptor = readSavedReadingKnowledgeCatalogDescriptor({ runRoot, runId: run });
    if (!descriptor) return { status: 'unavailable', reason: 'no-reading-knowledge-catalog' };
    const [, , , , query, offset, limit] = process.argv.slice(2);
    const catalog = await readReadingKnowledgeCatalog({ runRoot, runId: run, descriptor });
    const rows = query ? searchReadingKnowledgeCatalog(catalog, query) : [];
    const { values, ...pagination } = page(rows, { offset: offset ? Number(offset) : undefined, limit: limit ? Number(limit) : undefined }, { defaultLimit: 2, maxLimit: 4 });
    return { ...descriptor, ...pagination, entries: values };
  }
  const { captureCompletedReadingSessionPublicationSource } = await workflow('reading-session.mjs');
  const source = await captureCompletedReadingSessionPublicationSource({ runRoot, vaultRoot: root, run });
  const { inspectReadingFirstKnowledgeMergeCandidates, inspectReadingFirstPublicationSource } = await workflow('reading-first-runtime.mjs');
  let output;
  if (mode === 'knowledge') {
    const rows = await inspectReadingFirstKnowledgeMergeCandidates({ source, vaultRoot: root });
    const [, , , , knowledgeId, offset, limit] = process.argv.slice(2);
    const filtered = knowledgeId ? rows.filter(row => row.knowledge_id === knowledgeId) : rows;
    const { values, ...pagination } = page(filtered, { offset: offset ? Number(offset) : undefined,
      limit: limit ? Number(limit) : undefined }, { defaultLimit: 4, maxLimit: 6 });
    output = { ...pagination, comparisons: values.map(row => ({
      ...row,
      candidate_definition: row.candidate_definition.join('\n').slice(0, 480),
      registered_definition: row.registered_definition.join('\n').slice(0, 480),
    })) };
  } else if (mode === 'resources') {
    const data = await inspectReadingFirstPublicationSource(source);
    const locations = data.recipe.binding.configured_setup.source_locations;
    const originals = locations.map(({ path, vault_path, sha256, byte_length }) => ({ path: vault_path, source_path: path, sha256, byte_length }));
    const manifest = data.results_resource_manifest;
    const figures = (manifest?.resources ?? []).map(row => manifest.resource_repair?.resources.find(replacement => replacement.id === row.id) ?? row)
      .map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length }));
    output = { resources: [...originals, ...figures], basis: {
      recipe_fingerprint: data.recipe.recipe_fingerprint,
      candidate_fingerprint: data.candidate.presentation_fingerprint,
      reading_review_fingerprint: data.reading_review_fingerprint,
    } };
  } else {
    throw new Error('APA_OPENCODE_REVIEW_COMMAND_INVALID');
  }
  return output;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.stdout.write(JSON.stringify(await main()));
  } catch (error) {
    process.stderr.write(String(error.code ?? error.message) + '\n');
    process.exitCode = 1;
  }
}
