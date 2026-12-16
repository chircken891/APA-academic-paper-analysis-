import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import YAML from 'yaml';
import { KNOWLEDGE_ALIASES_PATH, parseRegisteredKnowledgeAliases, PHASE22_COMMIT_PATH } from './phase22-active-version.mjs';
import { fingerprintV3Json } from './semantic-package-validator.mjs';
import { readCurrentVaultContent, assertCurrentVaultContent, readCurrentRegisteredBytes, readCurrentRegisteredEntries } from './current-vault-content.mjs';
import { createLibraryBm25 } from '../lib/query-terms.mjs';
import { inspectManagedNote } from './phase22-managed-markdown.mjs';

const fail = (code, details = {}) => { throw Object.assign(new Error(code), { code, details }); };
const POLICY = 'current-shared-nodes-1.0';
const markdown = new MarkdownIt();
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const stripComments = value => value.replace(/<!--[\s\S]*?-->/gu, '');
const fold = value => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/[\p{White_Space}\p{P}]/gu, '') : '';
const sharedPath = path => /^Wiki\/(?:methods|concepts)\/[^/\\]+\.md$/u.test(path);
const registries = new WeakMap();
const bind = (root, snapshot, registry, policy) => {
  registries.set(registry, { root, snapshot, policy, fingerprint: fingerprintV3Json(registry) });
  return registry;
};

/** Only this process's current, unchanged committed read can authorize a configured render. */
export function assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot, registry, policy, paths = [] } = {}) {
  const record = registry && typeof registry === 'object' ? registries.get(registry) : undefined;
  if (typeof vaultRoot !== 'string' || !vaultRoot || !record || resolve(vaultRoot) !== record.root
    || (policy !== undefined && policy !== record.policy)
    || fingerprintV3Json(registry) !== record.fingerprint) fail('RF_KNOWLEDGE_REGISTRY_NOT_TRUSTED');
  if (record.snapshot) {
    assertCurrentVaultContent(record.snapshot, { paths });
    if (record.snapshot.generation.objects.some(row => row.path === KNOWLEDGE_ALIASES_PATH && row.kind === 'knowledge-aliases')) {
      readCurrentRegisteredBytes(record.snapshot, KNOWLEDGE_ALIASES_PATH);
    }
  }
  else {
    try {
      lstatSync(resolve(record.root, PHASE22_COMMIT_PATH));
    } catch (error) {
      if (error.code === 'ENOENT' && lstatSync(record.root).isDirectory()) return;
      throw error;
    }
    fail('RF_KNOWLEDGE_REGISTRY_NOT_TRUSTED');
  }
}

function registeredAliases(snapshot) {
  const object = snapshot.generation.objects.find(row => row.path === KNOWLEDGE_ALIASES_PATH && row.kind === 'knowledge-aliases');
  const aliases = new Map();
  if (!object) return aliases;
  const { bytes } = readCurrentRegisteredBytes(snapshot, object.path);
  for (const row of parseRegisteredKnowledgeAliases(bytes, snapshot.generation)) {
    const values = aliases.get(row.target_path) ?? [];
    values.push(row.alias);
    aliases.set(row.target_path, values);
  }
  return aliases;
}

/** Parse the current Markdown and preserve signed aliases separately from display aliases. */
export function readKnowledgeRegistryRow({ path, content, entityId, registeredAliases = [] }) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  const document = front && YAML.parseDocument(front[1], { uniqueKeys: true });
  if (!document || document.errors.length || !YAML.isMap(document.contents)) fail('RF_KNOWLEDGE_REGISTRY_METADATA_INVALID', { path });
  const metadata = document.toJS({ maxAliasCount: 100 });
  const id = metadata.knowledge_id ?? metadata.measure_id ?? metadata.concept_id ?? entityId;
  const canonical = metadata.canonical_key ?? metadata.measure_id ?? metadata.concept_id ?? id;
  const aliases = metadata.aliases ?? [];
  const title = basename(path, '.md');
  if (typeof id !== 'string' || !id || typeof canonical !== 'string' || !canonical
    || !Array.isArray(aliases) || aliases.some(value => typeof value !== 'string')) {
    return { id: entityId, entity_id: entityId, canonical_key: entityId, title, aliases: [], path, unavailable: true, current_content: true };
  }
  const body = content.slice(front[0].length);
  const tokens = markdown.parse(stripComments(body), {}), definitionsByLanguage = {};
  let titleZh = metadata.title?.['zh-CN'], titleEn = metadata.title?.en, eligible = null, introductory;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'heading_open' && token.tag === 'h1') {
      const name = tokens[i + 1]?.content;
      titleEn ??= name?.startsWith(title + ' / ') ? name.slice(title.length + 3) : undefined;
      eligible = 'introduction';
    } else if (token.type === 'heading_open') {
      const name = tokens[i + 1]?.content ?? '';
      eligible = /^(?:中文|定义|概念定义|方法定义)(?![\p{L}\p{N}])/u.test(name) ? 'zh-CN'
        : /^(?:English|Definition)\b/iu.test(name) ? 'en' : null;
      if (eligible && definitionsByLanguage[eligible]) eligible = null;
    } else if (eligible && token.type === 'paragraph_open') {
      const paragraph = tokens[i + 1];
      const outsideLinks = [];
      let link = false;
      for (const child of paragraph?.children ?? []) {
        if (child.type === 'link_open') link = true;
        else if (child.type === 'link_close') link = false;
        else if (!link && child.type === 'text') outsideLinks.push(child.content);
      }
      if (outsideLinks.some(value => /[\p{L}\p{N}]{2}/u.test(value))) {
        const value = paragraph.content.trim();
        if (eligible === 'introduction') introductory ??= value;
        else definitionsByLanguage[eligible] = value;
        eligible = null;
      }
    }
  }
  if (introductory) {
    const fallbackLanguage = ['zh-CN', 'en'].includes(metadata.language) ? metadata.language
      : /\p{Script=Han}/u.test(introductory) ? 'zh-CN' : 'en';
    definitionsByLanguage[fallbackLanguage] ??= introductory;
  }
  const definitions = ['zh-CN', 'en'].flatMap(language => definitionsByLanguage[language] ?? []);
  const state = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(body);
  if (state) {
    try {
      const embedded = JSON.parse(Buffer.from(state[1], 'base64')).item.title;
      titleZh = embedded?.['zh-CN'] ?? titleZh;
      titleEn = embedded?.en ?? titleEn;
    }
    catch { fail('RF_KNOWLEDGE_REGISTRY_METADATA_INVALID', { path }); }
  }
  return { id, entity_id: entityId, canonical_key: canonical, title, ...(typeof titleZh === 'string' ? { title_zh: titleZh } : {}),
    ...(typeof titleEn === 'string' ? { title_en: titleEn } : {}), aliases, path,
    ...(registeredAliases.length ? { registered_aliases: [...registeredAliases] } : {}),
    ...(definitions.length ? { definitions, definitions_by_language: definitionsByLanguage } : {}),
    ...(typeof metadata.language === 'string' ? { language: metadata.language } : {}), content, current_content: true,
    content_sha256: sha(content) };
}

/** Build reuse candidates from the committed inventory and current registered content, never from a vault-wide scan.
 * A supplied `binding` (reading_first_binding, run control or prepared run) supplies its frozen policy and vault root. */
export async function readCommittedReadingFirstKnowledgeRegistry({ vaultRoot, policy, binding } = {}) {
  if (binding !== undefined) {
    const frozen = (binding?.runControl?.reading_first_binding ?? binding?.reading_first_binding ?? binding)?.configured_setup?.knowledge_registry;
    if (!frozen) fail('RF_KNOWLEDGE_REGISTRY_BINDING_POLICY_REQUIRED');
    if (policy !== undefined && policy !== frozen.policy) fail('RF_KNOWLEDGE_REGISTRY_POLICY_MISMATCH');
    if (vaultRoot !== undefined && typeof frozen.vault_root === 'string' && resolve(vaultRoot) !== resolve(frozen.vault_root)) fail('RF_KNOWLEDGE_REGISTRY_ROOT_MISMATCH');
    policy = frozen.policy; vaultRoot ??= frozen.vault_root;
  }
  policy ??= POLICY;
  if (typeof vaultRoot !== 'string' || !vaultRoot) fail('RF_KNOWLEDGE_REGISTRY_ROOT_REQUIRED');
  if (['committed-generation-1.0', 'committed-shared-nodes-1.0'].includes(policy)) fail('READING_BINDING_RETIRED');
  if (policy !== POLICY) fail('RF_KNOWLEDGE_REGISTRY_POLICY_INVALID');
  const root = resolve(vaultRoot);
  if (!lstatSync(root).isDirectory()) fail('RF_KNOWLEDGE_REGISTRY_ROOT_REQUIRED');
  try {
    lstatSync(resolve(root, PHASE22_COMMIT_PATH));
  } catch (error) {
    if (error.code === 'ENOENT') return bind(root, null, [], policy);
    throw error;
  }
  const snapshot = await readCurrentVaultContent({ vaultRoot: root });
  if (!snapshot.ok) fail('RF_KNOWLEDGE_REGISTRY_COMMITTED_INVALID', { errors: snapshot.errors });
  assertCurrentVaultContent(snapshot);
  const currentContents = readCurrentRegisteredEntries(snapshot, snapshot.generation.shared_nodes.map(node => node.path));
  const objects = new Map(snapshot.generation.objects.map(row => [row.path, row]));
  const signedAliases = registeredAliases(snapshot);
  const registry = snapshot.generation.shared_nodes.map(node => {
    const object = objects.get(node.path);
    if (object?.kind !== 'support') fail('RF_KNOWLEDGE_REGISTRY_BINDING_INVALID', { path: node.path });
    const entry = currentContents.get(node.path);
    if (!entry) {
      if (!snapshot.diagnostics.some(row => row.path === node.path)) fail('RF_KNOWLEDGE_REGISTRY_BINDING_INVALID', { path: node.path });
      return { id: node.entity_id, entity_id: node.entity_id, canonical_key: node.entity_id, title: basename(node.path, '.md'), aliases: [], path: node.path,
        ...(signedAliases.has(node.path) ? { registered_aliases: signedAliases.get(node.path) } : {}),
        unavailable: true, current_content: true };
    }
    const bytes = entry.bytes;
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ...readKnowledgeRegistryRow({ path: node.path, content, entityId: node.entity_id, registeredAliases: signedAliases.get(node.path) }), content_sha256: entry.sha256 };
  });
  assertCurrentVaultContent(snapshot);
  return bind(root, snapshot, registry, policy);
}

/** Preview-only access to a registered asset under the current-content policy. */
export function readCommittedReadingFirstRegistryResource({ vaultRoot, registry, path } = {}) {
  assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot, registry });
  const record = registries.get(registry);
  if (!record.snapshot) fail('RF_KNOWLEDGE_REGISTRY_ASSET_UNREGISTERED', { path });
  if (!record.snapshot.generation.objects.some(row => row.kind === 'asset' && row.path === path)) fail('RF_KNOWLEDGE_REGISTRY_ASSET_UNREGISTERED', { path });
  return readCurrentRegisteredBytes(record.snapshot, path);
}

/** Expose only registered paper paths for preview navigation, without authorizing paper reads. */
export function inspectCommittedReadingFirstRegistry({ vaultRoot, registry } = {}) {
  assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot, registry });
  const { snapshot } = registries.get(registry);
  const info = { generation_id: snapshot?.generation_id ?? null,
    paper_paths: snapshot ? snapshot.generation.papers.flatMap(paper => Object.values(paper.paths)) : [],
    asset_paths: snapshot ? snapshot.generation.objects.filter(row => row.kind === 'asset').map(row => row.path) : [] };
  if (snapshot) assertCurrentVaultContent(snapshot);
  return info;
}

const CATALOG_PROFILE = 'reading-knowledge-catalog-1.0';
const CATALOG_PATH = 'control/knowledge/committed.json';
const boundedString = (value, length) => typeof value === 'string' ? [...value].slice(0, length).join('') : undefined;

async function physicalCatalogFile(runRoot, create = false) {
  let current = runRoot;
  for (const prefix of ['control', 'knowledge']) {
    current = resolve(current, prefix);
    if (create) await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(current)).isDirectory() || await realpath(current) !== current) fail('RF_KNOWLEDGE_CATALOG_PATH_INVALID');
  }
  const path = resolve(runRoot, CATALOG_PATH);
  try {
    if (!(await lstat(path)).isFile() || await realpath(path) !== path) fail('RF_KNOWLEDGE_CATALOG_PATH_INVALID');
    return { path, bytes: await readFile(path) };
  } catch (error) {
    if (error.code === 'ENOENT') return { path };
    throw error;
  }
}

function parseCatalog(bytes, { runId } = {}) {
  const value = JSON.parse(bytes.toString('utf8'));
  if (value?.profile !== CATALOG_PROFILE || value.run_id !== runId || !Array.isArray(value.rows)
    || !['available', 'partial', 'empty', 'unavailable'].includes(value.status)) fail('RF_KNOWLEDGE_CATALOG_INVALID');
  return value;
}

function describeCatalog(bytes, runId) {
  const catalog = parseCatalog(bytes, { runId });
  return { profile: CATALOG_PROFILE, status: catalog.status, generation_id: catalog.generation_id, count: catalog.rows.length,
    ...(catalog.reason ? { reason: catalog.reason } : {}), reference: { path: CATALOG_PATH, sha256: sha(bytes), byte_length: bytes.length } };
}

export function readSavedReadingKnowledgeCatalogDescriptor({ runRoot, runId }) {
  const path = resolve(runRoot, CATALOG_PATH);
  let descriptor;
  try {
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) fail('RF_KNOWLEDGE_CATALOG_PATH_INVALID');
    descriptor = describeCatalog(readFileSync(path), runId);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const statePath = resolve(runRoot, 'control', 'science-state.json');
  try {
    if (!lstatSync(statePath).isFile() || realpathSync(statePath) !== statePath) fail('RF_KNOWLEDGE_CATALOG_PATH_INVALID');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (state?.data?.prepared?.runControl?.run_id !== runId || !state.data.knowledge_catalog || state.fingerprint !== fingerprintV3Json(state.data)
      || fingerprintV3Json(state.data.knowledge_catalog) !== fingerprintV3Json(descriptor)) fail('RF_KNOWLEDGE_CATALOG_CHANGED');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return descriptor;
}

/** Freeze the lookup index once per run so concurrent requests share one catalogue and fingerprint. */
export async function prepareReadingKnowledgeCatalog({ runRoot, runId, vaultRoot } = {}) {
  const rel = relative(vaultRoot, runRoot);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
    || await realpath(runRoot) !== runRoot) fail('RF_KNOWLEDGE_CATALOG_PATH_INVALID');
  let { path, bytes } = await physicalCatalogFile(runRoot, true);
  if (!bytes) {
    const catalog = { profile: CATALOG_PROFILE, run_id: runId, status: 'empty', generation_id: null, rows: [] };
    try {
      const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot });
      catalog.generation_id = inspectCommittedReadingFirstRegistry({ vaultRoot, registry }).generation_id;
      catalog.rows = registry.filter(row => sharedPath(row.path)).map(row => {
        const { content, definitions, definitions_by_language, current_content, ...identity } = row;
        return { ...identity, ...(definitions_by_language ? {
          definitions_by_language: Object.fromEntries(Object.entries(definitions_by_language)
            .map(([language, definition]) => [language, boundedString(definition, 900)])),
        } : {}) };
      });
      catalog.status = catalog.rows.some(row => row.unavailable) ? 'partial' : catalog.rows.length ? 'available' : 'empty';
      if (catalog.status === 'empty') catalog.reason = catalog.generation_id ? 'no-registered-shared-nodes' : 'no-committed-generation';
    } catch (error) {
      catalog.status = 'unavailable';
      catalog.reason = error.code ?? 'RF_KNOWLEDGE_CATALOG_READ_FAILED';
    }
    const staging = resolve(dirname(path), randomUUID() + '.tmp');
    await writeFile(staging, JSON.stringify(catalog) + '\n', { flag: 'wx' });
    try { await link(staging, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(staging); }
    bytes = (await physicalCatalogFile(runRoot)).bytes;
  }
  return describeCatalog(bytes, runId);
}

export async function readReadingKnowledgeCatalog({ runRoot, runId, descriptor } = {}) {
  if (descriptor?.profile !== CATALOG_PROFILE || descriptor.reference?.path !== CATALOG_PATH) fail('RF_KNOWLEDGE_CATALOG_REQUIRED');
  const { bytes } = await physicalCatalogFile(runRoot);
  if (!bytes || bytes.length !== descriptor.reference.byte_length || sha(bytes) !== descriptor.reference.sha256) fail('RF_KNOWLEDGE_CATALOG_CHANGED');
  const value = parseCatalog(bytes, { runId });
  if (descriptor.status !== value.status || descriptor.generation_id !== value.generation_id
    || descriptor.reason !== value.reason || descriptor.count !== value.rows.length) fail('RF_KNOWLEDGE_CATALOG_CHANGED');
  return value;
}

export function searchReadingKnowledgeCatalog(catalog, query) {
  if (typeof query !== 'string' || !query.trim() || query.length > 512) fail('RF_KNOWLEDGE_QUERY_INVALID');
  const key = fold(query);
  if (!key) fail('RF_KNOWLEDGE_QUERY_INVALID');
  const rows = catalog.rows.filter(row => !row.unavailable);
  const documents = rows.map(row => ({ id: row.path, content: [
    row.title, row.title_en, row.title_zh, ...(row.aliases ?? []), ...(row.registered_aliases ?? []),
    ...Object.values(row.definitions_by_language ?? {}),
  ].filter(Boolean).join(' ') }));
  const bm25 = createLibraryBm25(documents).search(query, { combineWith: 'OR' });
  const byScore = new Map(bm25.map(hit => [hit.id, hit]));
  return rows.flatMap(row => {
    const identity = [row.id, row.entity_id, row.canonical_key].some(value => fold(value) === key);
    const title = [row.title, row.title_en, row.title_zh].some(value => fold(value) === key);
    const alias = [...(row.aliases ?? []), ...(row.registered_aliases ?? [])].some(value => fold(value) === key);
    const hit = byScore.get(row.path);
    const reasons = [...(identity ? ['stable-identity'] : []), ...(title ? ['canonical-name'] : []), ...(alias ? ['alias'] : []),
      ...(hit ? ['bm25'] : [])];
    return reasons.length ? [{ ...row, reasons, match_rank: identity ? 3 : title ? 2 : alias ? 1 : 0, score: hit?.score ?? 0 }] : [];
  }).sort((a, b) => b.match_rank - a.match_rank || b.score - a.score || a.path.localeCompare(b.path));
}

/** Recheck the exact assigned path against the live registration before returning page text. */
const originalPaperPath = value => /^Wiki\/sources\/[^/\\]+\.md$/u.test(value ?? '');
const applicationHeadings = /^(?:论文应用 \/ Paper applications|论文应用增补 \/ Additional paper applications)$/u;

function directApplicationPaths(markdownText, source) {
  const state = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(markdownText);
  const body = /<!-- AUTO:START shared-knowledge -->([\s\S]*?)<!-- AUTO:END shared-knowledge -->/u.exec(markdownText)?.[1];
  if (!state || !body || !body.includes(state[0])) return { paperIds: new Set(), links: new Set() };
  let paperIds;
  try {
    const { applications } = JSON.parse(Buffer.from(state[1], 'base64').toString('utf8'));
    paperIds = new Set(applications.map(row => row.paper_id));
  } catch { fail('RF_KNOWLEDGE_APPLICATIONS_INVALID'); }
  const tokens = markdown.parse(stripComments(body), {}), links = new Set();
  let inApplications = false;
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'heading_open' && ['h1','h2'].includes(token.tag)) {
      inApplications = token.tag === 'h2' && applicationHeadings.test(tokens[index + 1]?.content?.trim() ?? '');
    }
    if (!inApplications || token.type !== 'inline') continue;
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue;
      try {
        const link = decodeURIComponent((child.attrGet('href') ?? '').split(/[?#]/u, 1)[0]);
        if (!link || /^[\\/]|[\\:]/u.test(link)) continue;
        const candidate = posix.normalize(posix.join(posix.dirname(source), link));
        if (/^Wiki\/(?:sources|translations)\/[^/\\]+\.md$/u.test(candidate)) links.add(candidate);
      } catch { /* Invalid or non-vault links cannot grant access. */ }
    }
  }
  return { paperIds, links };
}

function relatedOriginals(snapshot, { paperIds, links }) {
  const papers = [], withheld = Object.create(null);
  for (const paper of snapshot.generation.papers) {
    const paths = Object.entries(paper.paths);
    if (!paperIds.has(paper.paper_id) || !paths.some(([, path]) => links.has(path))) continue;
    const originals = paths.filter(([, path]) => originalPaperPath(path));
    if (originals.length !== 1) {
      withheld.original_language_unresolved = (withheld.original_language_unresolved ?? 0) + 1;
      continue;
    }
    const [[language, path]] = originals;
    if (!snapshot.generation.objects.some(row => row.path === path && row.kind === 'v3-note')) {
      withheld.original_not_registered = (withheld.original_not_registered ?? 0) + 1;
      continue;
    }
    papers.push({ paper_id: paper.paper_id, path, language });
  }
  return { papers, withheld };
}

function disclosedPaper(snapshot, selection) {
  const { bytes } = readCurrentRegisteredBytes(snapshot, selection.path);
  const note = inspectManagedNote(bytes);
  if (note.frontmatter.paper_id !== selection.paper_id || note.frontmatter.language !== selection.language) {
    fail('RF_KNOWLEDGE_APPLICATION_IDENTITY_INVALID', { path: selection.path });
  }
  const content = note.regions.map(region => {
    const text = stripComments(region.bytes.toString('utf8')).trim();
    const lines = text.split(/\r?\n/u);
    const personalHeading = markdown.parse(text, {}).find((row,index,tokens) => {
      if (row.type !== 'heading_open' || !row.map) return false;
      const heading = (tokens[index + 1]?.children ?? []).filter(child => child.type === 'text' || child.type === 'code_inline')
        .map(child => child.content).join('').trim();
      return /^(?:Personal Notes|个人笔记|个人备注)$/iu.test(heading);
    });
    return personalHeading ? lines.slice(0, personalHeading.map[0]).join('\n').trim() : text;
  }).filter(Boolean).join('\n\n');
  if (!content) fail('RF_KNOWLEDGE_APPLICATION_CONTENT_UNAVAILABLE', { path: selection.path });
  return { ...selection, sha256: sha(Buffer.from(content)), content };
}

export async function readReadingKnowledgeCatalogEntry({ vaultRoot, catalog, path, expectedSha256,
  includePaperApplications = false, applicationPath, expectedApplicationSha256 } = {}) {
  const row = sharedPath(path) && catalog.rows.find(entry => entry.path === path && !entry.unavailable);
  if (!row) fail('RF_KNOWLEDGE_CATALOG_ENTRY_UNASSIGNED');
  if (expectedSha256 !== row.content_sha256) fail('RF_KNOWLEDGE_CATALOG_ENTRY_VERSION_REQUIRED', { expected_sha256: row.content_sha256 });
  const snapshot = await readCurrentVaultContent({ vaultRoot });
  if (!snapshot.ok) fail('RF_KNOWLEDGE_REGISTRY_COMMITTED_INVALID', { errors: snapshot.errors });
  assertCurrentVaultContent(snapshot, { paths: [path] });
  if (!snapshot.generation.shared_nodes.some(node => node.path === path && node.entity_id === row.entity_id)) {
    fail('RF_KNOWLEDGE_CATALOG_ENTRY_IDENTITY_CHANGED', { path });
  }
  const { bytes, sha256 } = readCurrentRegisteredBytes(snapshot, path);
  if (sha256 !== expectedSha256) fail('RF_KNOWLEDGE_CATALOG_ENTRY_CHANGED', { path, expected_sha256: expectedSha256, actual_sha256: sha256 });
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!includePaperApplications && applicationPath === undefined) return { path, sha256, content: stripComments(text) };
  const { papers, withheld } = relatedOriginals(snapshot, directApplicationPaths(text, path));
  if (applicationPath !== undefined) {
    const selected = papers.find(row => row.path === applicationPath);
    if (!selected) fail('RF_KNOWLEDGE_APPLICATION_UNASSIGNED');
    const related = disclosedPaper(snapshot, selected);
    if (expectedApplicationSha256 !== related.sha256) fail('RF_KNOWLEDGE_APPLICATION_VERSION_CHANGED', { path: related.path, expected_sha256: related.sha256 });
    return related;
  }
  const applications = papers.flatMap(selection => {
    try {
      const { content, ...descriptor } = disclosedPaper(snapshot, selection);
      return [descriptor];
    } catch {
      withheld.original_content_unavailable = (withheld.original_content_unavailable ?? 0) + 1;
      return [];
    }
  });
  return { path, sha256, applications, withheld, applications_sha256: fingerprintV3Json({ applications, withheld }) };
}
