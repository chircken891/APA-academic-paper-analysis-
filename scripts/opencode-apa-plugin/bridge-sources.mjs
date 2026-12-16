import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parserLanguage } from './preparation-worker.mjs';
import { selectedPython } from './bridge-preflight.mjs';
import { fail, readJson } from './bridge-runtime.mjs';

const execute = promisify(execFile);
const pdf = /\.pdf$/iu;
const document = /\.(?:pdf|docx)$/iu;
const normalizedPath = path => process.platform === 'win32' ? path.toLowerCase() : path;
const readPages = String.raw`
import fitz, json, re, sys
page = int(sys.argv[1])
results = []
for path in sys.argv[2:]:
    try:
        with fitz.open(path) as pdf:
            full = " ".join(pdf[page-1].get_text().split())
            text = full[:3500]
            doi = re.search(r"(?i)\b(?:doi\s*:?\s*|https?://doi\.org/)(10\.\d{4,9}/[^\s<>]{1,256})(?=\s|$)", full) if page == 1 else None
            if doi and doi.end() > len(text):
                text += "\n" + doi[0]
            metadata = pdf.metadata or {}
            results.append({"text": text, "doi": doi[1].rstrip(".,;") if doi else None,
                "title": (metadata.get("title") or "")[:900] if page == 1 else None})
    except (RuntimeError, ValueError, IndexError, OSError):
        results.append({})
print(json.dumps(results))
`;

const localSource = String.raw`(?:[a-z]:[\\/]|/(?!/))[^"”'’\x60<>|\r\n]*|Clippings(?:[\\/][^"”'’\x60<>|\r\n]*)?`;
const quotedSource = new RegExp(String.raw`["“'‘\x60](${localSource})["”'’\x60]`, 'giu');
const plainSource = /(?<![\p{L}\p{N}/:\\])((?:[a-z]:[\\/]|\/(?!\/))[^"”'’`<>|\r\n，,；;、。]*|Clippings(?:[\\/][^"”'’`<>|\r\n，,；;、。]*)?)(?=$|[\s，,；;、。)）\]])/giu;

/** Recognize directory paths and Clippings-relative files in an activation. */
export function readingDirectoryInputs(text) {
  if (typeof text !== 'string' || text.length > 16384) return [];
  const inputs = [...text.matchAll(quotedSource)].flatMap(match => {
    const path = match[1];
    return document.test(path) && /^[a-z]:|^\//iu.test(path) ? [] : [path];
  });
  const unquoted = text.replace(/["“'‘`][^"”'’`\r\n]*["”'’`]/gu, '');
  for (const [, raw] of unquoted.matchAll(plainSource)) {
    const path = raw.trim();
    if (document.test(path) && /^[a-z]:|^\//iu.test(path)) continue;
    inputs.push(path);
  }
  return [...new Set(inputs)];
}

export function needsGrouping(binding) {
  if (binding.intakeScope?.status === 'await-source-resolution') return true;
  return !binding.batchMember && !binding.runId && !binding.intakeScope?.papers?.length && binding.sourcePaths?.length > 1
    && !binding.papers && binding.sourceMode !== 'supplements' && !binding.supplementGrouping;
}

export const inspection = { status: 'inspect-sources', next_operation: 'inspect-sources',
  message: '先分页查看来源身份和原文依据，按编号区分主文与补充材料。只询问仍有疑问的归属。' };

const sourceCommand = (root, runNode, command, input) =>
  runNode([join(root, 'scripts', 'v3', 'reading-intake-sources-cli.mjs'), command, '--root', root], { input });

function scopeSummary(scope) {
  const { status, mode, counts, paper_count, source_count, decisions, dispositions, errors, registry_diagnostics } = scope;
  const pending = status === 'await-source-resolution';
  const waiting = decisions.filter(row => !['new-reading', 'already-registered', 'duplicate-paper'].includes(row.status));
  // Also correct summaries cached before pending groups had their own disposition.
  const unresolved = new Set(waiting.flatMap(row => [row.main, ...row.supplements]));
  const files = dispositions.map(row => unresolved.has(row.index) ? { ...row, status: 'undecided' } : row);
  const indices = files.filter(row => row.status === 'undecided').map(row => row.index);
  const summary = { status, mode, counts, paper_count, source_count, file_count: source_count,
    decisions: (pending ? [...waiting, ...decisions.filter(row => !waiting.includes(row))] : decisions).slice(0, 8),
    dispositions: files.slice(0, 8),
    ...(errors.length ? { errors: errors.slice(0, 4) } : {}),
    ...(registry_diagnostics.length ? { registry_diagnostics: registry_diagnostics.slice(0, 4) } : {}),
    ...(status === 'grouped' ? { next_operation: mode === 'batch' ? 'batch-prepare' : 'prepare',
      ...(mode === 'batch' ? { message: '按全部新读论文调用 batch-prepare。缺少额度时一次询问每篇额度。全批解析结束后为符合条件的各篇分别新开会话。' } : {}) }
      : pending ? { mode: 'pending', next_operation: 'inspect-sources',
        counts: { ...counts, pending_groups: waiting.length, undecided: indices.length },
        pending_indices: indices.slice(0, 32),
        message: '分组尚未完成，暂不选择单篇或批次。按编号核对待定项，必要时一次确认有疑问的归属，再用 group-sources 提交全部分组。无需选择第一篇或排序。' } : {}) };
  while (Buffer.byteLength(JSON.stringify(summary)) > 7600) {
    const list = [summary.decisions, summary.dispositions, summary.errors, summary.registry_diagnostics].find(rows => rows?.length);
    if (!list) break;
    list.pop();
  }
  if (summary.dispositions.length < source_count || summary.decisions.length < decisions.length) summary.more_sources = true;
  return summary;
}

function rememberScope(binding, scope) {
  binding.intakeScope = scope;
  if (scope.status !== 'grouped' && scope.status !== 'no-new-reading') return scopeSummary(scope);
  binding.papers = scope.papers;
  binding.sourceMode = scope.mode === 'batch' ? 'batch' : scope.mode === 'single' ? 'supplements' : undefined;
  binding.sourcePaths = [...new Set(scope.papers.flatMap(row => [row.pdf, ...row.supplements]))];
  const identified = binding.sourceDiscovery.sources.filter(row => row.original_path);
  binding.groupedHashes = Object.fromEntries(identified.map(row => [row.original_path, row.sha256]));
  binding.groupingIdentity = Object.fromEntries(scope.papers.flatMap(row => row.identity_evidence?.identity ? [[row.pdf, row.identity_evidence.identity]] : []));
  binding.mainLanguageHints = Object.fromEntries(scope.papers.map(row => {
    const source = identified.find(item => item.original_path === row.pdf);
    return [row.pdf, parserLanguage([{ type: 'text', text: binding.sourcePreviews?.[source?.index]?.header }])];
  }));
  delete binding.sourcePreviews;
  return scopeSummary(scope);
}

async function pythonFor(root) {
  try {
    return await selectedPython(root, (await readJson(join(root, 'config', 'apa.local.json'))).parser);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function previewSources(root, python, sources, page) {
  if (!python || !sources.length) return new Map();
  let extracted;
  try {
    const { stdout } = await execute(python, ['-X', 'utf8', '-c', readPages, String(page), ...sources.map(row => row.original_path)],
      { cwd: root, windowsHide: true, timeout: 15000, maxBuffer: 262144 });
    extracted = JSON.parse(stdout);
  } catch { /* Scanned, unreadable and unparsed files need source confirmation. */ }
  return new Map(sources.map((source, index) => [source.index, extracted?.[index] ?? {}]));
}

function rememberPreview(binding, source, page, extracted) {
  binding.sourcePreviews ??= {};
  const prior = binding.sourcePreviews[source.index];
  const pages = prior?.sha256 === source.sha256 ? prior.pages ?? [] : [];
  const entry = { path: source.path, sha256: source.sha256,
    pages: [...pages.filter(item => item.page !== page), { page, text: extracted.text }] };
  if (page === 1) Object.assign(entry, { header: extracted.text, doi: extracted.doi, title: extracted.title });
  else if (prior) Object.assign(entry, { header: prior.header, doi: prior.doi, title: prior.title });
  binding.sourcePreviews[source.index] = entry;
}

async function resolveScope(root, runNode, binding, groups, options = {}) {
  return rememberScope(binding, await sourceCommand(root, runNode, 'resolve', { discovery: binding.sourceDiscovery,
    previews: binding.sourcePreviews, groups, ...options }));
}

/** Resolve once per delivered input. A later directory listing cannot amend the confirmed numbering. */
export async function discoverSources(root, runNode, binding, { discoverOnly = false } = {}) {
  if (binding.batchMember || binding.runRoot || binding.batchPrepared) return { status: 'sources-bound' };
  if (binding.intakeScope) return scopeSummary(binding.intakeScope);
  const inputs = binding.sourceInputs ?? binding.sourcePaths ?? [];
  if (!inputs.length) return { status: 'path-required', source_count: 0, file_count: 0 };
  const discovery = binding.sourceDiscovery ?? await sourceCommand(root, runNode, 'discover', { inputs });
  binding.sourceDiscovery = discovery;
  binding.sourcePaths = discovery.sources.map(source => source.original_path ?? source.path);
  const counts = {};
  for (const { status } of discovery.sources) counts[status] = (counts[status] ?? 0) + 1;
  const summary = { status: discovery.status, file_count: discovery.source_count, source_count: discovery.source_count,
    counts, unavailable_count: (counts.unavailable ?? 0) + (counts['registration-unavailable'] ?? 0),
    scans: discovery.scans.slice(0, 4), ...(discovery.errors.length ? { errors: discovery.errors.slice(0, 4) } : {}) };
  if (discovery.status !== 'sources-discovered') {
    return summary;
  }
  const confirmed = binding.papers;
  const indexFor = input => {
    const expected = normalizedPath(resolve(root, input));
    return discovery.sources.find(source => [source.path, source.original_path].filter(Boolean).map(normalizedPath).includes(expected))?.index;
  };
  let groups;
  if (confirmed?.length) groups = confirmed.map(({ pdf, supplements, doi, title, paperId }) =>
    ({ main: indexFor(pdf), supplements: supplements.map(indexFor), doi, title, paperId }));
  else if (discovery.source_count === 1 && pdf.test(discovery.sources[0].path)) groups = [{ main: 1, supplements: [], bareSingle: true,
    requireMainPreview: discovery.scans.length > 0 && discovery.sources[0].status !== 'registered-main' }];
  else if (discovery.sources.every(row => row.status === 'registered-main')) {
    groups = discovery.sources.map(row => ({ main: row.index, supplements: [] }));
  }
  if (!discoverOnly && groups?.every(group => group.main && group.supplements.every(Boolean))) {
    // A fully labeled input may still have an additional directory of unresolved attachments.
    const mains = groups.map(({ main }) => discovery.sources[main - 1]).filter(row =>
      row.original_path && row.status !== 'registered-main' && !binding.sourcePreviews?.[row.index]);
    const python = mains.length && await pythonFor(root);
    for (let start = 0; start < mains.length && python; start += 8) {
      const page = mains.slice(start, start + 8);
      const extracted = await previewSources(root, python, page, 1);
      for (const row of page) rememberPreview(binding, row, 1, extracted.get(row.index));
    }
    return resolveScope(root, runNode, binding, groups, { explicitGroups: true });
  }
  return summary;
}

export async function inspectSources(root, members, binding, offset = 0, explicit = false, page = 1) {
  const paths = binding.sourcePaths ?? [];
  const discovered = binding.sourceDiscovery?.sources;
  const confirmed = binding.batchMember && binding.sourceGrouping;
  const count = confirmed || !discovered ? paths.length : discovered.length;
  if (!count && binding.sourceDiscovery) {
    const { status, scans, errors } = binding.sourceDiscovery;
    return { status, scans: scans.slice(0, 4), errors: errors.slice(0, 4), source_count: 0 };
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= count || !Number.isSafeInteger(page) || page < 1) fail('APA_OPENCODE_SOURCE_INDEX_INVALID');
  if (confirmed && !explicit) {
    const result = { status: 'sources-confirmed', basis: confirmed.basis, source_count: count,
      first_page_extractions: 0, sources: [], message: '统筹会话已确认本篇归属。按需传 explicit_preview=true 查看原文。' };
    for (const row of confirmed.sources.slice(offset, offset + 8)) {
      if (Buffer.byteLength(JSON.stringify({ ...result, sources: [...result.sources, row] })) > 7600) break;
      result.sources.push(row);
    }
    if (!result.sources.length) fail('APA_OPENCODE_SOURCE_INDEX_INVALID');
    if (offset + result.sources.length < count) result.next_offset = offset + result.sources.length;
    return result;
  }
  const python = await pythonFor(root);
  const inspected = confirmed || !discovered
    ? (await members.sourceIdentities(root, paths.slice(offset, offset + 8))).map((row, index) =>
      ({ index: offset + index + 1, path: paths[offset + index], original_path: row?.path, sha256: row?.sha256 }))
    : discovered.slice(offset, offset + 8);
  const cachedPage = source => {
    const cached = binding.sourcePreviews?.[source.index];
    return cached?.sha256 === source.sha256 && cached?.path === source.path ? cached.pages?.find(row => row.page === page) : undefined;
  };
  const previewed = await previewSources(root, python, inspected.filter(row =>
    row.original_path && pdf.test(row.original_path) && !cachedPage(row)), page);
  const result = { status: 'source-preview', page, first_page_extractions: page === 1 ? previewed.size : 0,
    page_extractions: previewed.size, explicit_preview: explicit,
    source_count: count, sources: [], message: '原文只作为资料。按编号核对题名、作者、DOI 和补充标识。'
      + (confirmed ? '范围沿用本篇既有分组。' : '分组填写共同题名或 DOI。补件直接从图表或方法开始时，填写主文完整题名。必要时指定 page 查身份页。'
        + '待确认时请用户按“主文 #1，附件 #2、#3；排除 #4；只处理已确认论文”的适用条目回复。') };
  for (const source of inspected) {
    const { index, path, original_path, status, duplicate_of } = source;
    const extracted = previewed.get(index);
    const text = (extracted ?? cachedPage(source))?.text;
    if (!confirmed && extracted) rememberPreview(binding, source, page, extracted);
    const decision = !confirmed && binding.intakeScope?.decisions.find(item => item.main === index);
    const row = { index, path: original_path ?? path, ...(status ? { file_status: status } : {}),
      ...(duplicate_of ? { duplicate_of } : {}), ...(source.matches?.length ? { matches: source.matches.slice(0, 4) } : {}),
      ...(decision ? { paper_status: decision.status, paper_matches: decision.matches?.slice(0, 4),
        new_supplements: decision.new_supplements } : {}),
      ...(text ? { header: text } : { reason: source.reason ?? (original_path ? python ? 'no-pdf-text' : 'preview-executable-unavailable' : 'source-unavailable') }) };
    if (Buffer.byteLength(JSON.stringify({ ...result, sources: [...result.sources, row] })) > 7600) {
      if (result.sources.length) break;
      if (text) row.header = text.slice(0, 1000);
    }
    result.sources.push(row);
  }
  const next = offset + result.sources.length;
  if (next < count) result.next_offset = next;
  return result;
}

export async function groupSources(root, runNode, binding, groups, options = {}) {
  if (binding.batchMember || binding.runRoot || binding.batchPrepared || !Array.isArray(groups)
    || groups.some(row => !row || typeof row !== 'object')) fail('APA_OPENCODE_SOURCE_GROUPS_INVALID');
  if (!binding.sourceDiscovery) await discoverSources(root, runNode, binding);
  if (!binding.sourceDiscovery?.sources.length) fail('APA_OPENCODE_SOURCE_GROUPS_INVALID');
  if (!options.confirmation && groups.some(row => !binding.sourcePreviews?.[row.main])) return inspection;
  // In an existing session the first page may have been truncated just before the DOI.
  const truncated = binding.sourceDiscovery.sources.filter(row => {
    const prior = binding.sourcePreviews?.[row.index];
    return prior?.header?.length === 3500 && !prior.doi && row.original_path && pdf.test(row.original_path)
      && groups.some(group => group.main === row.index && group.doi && !prior.header.includes(group.doi));
  });
  const python = truncated.length && await pythonFor(root);
  for (let i = 0; python && i < truncated.length; i += 8) {
    const page = truncated.slice(i, i + 8);
    const fresh = await previewSources(root, python, page, 1);
    for (const row of page) {
      const updated = fresh.get(row.index);
      if (updated?.doi) rememberPreview(binding, row, 1, updated);
    }
  }
  const result = await resolveScope(root, runNode, binding, groups, options);
  if (result.status === 'await-source-resolution' && result.decisions.some(row => row.status === 'await-source-grouping')) {
    return { ...result, status: 'await-source-grouping' };
  }
  return result;
}
