import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { identifyReadingSourceOriginal, readRegisteredSourceMatchMetadata } from './reading-source-policy.mjs';

const pdf = /\.pdf$/iu;
const document = /\.(?:pdf|docx)$/iu;
const supplementHeading = /^(?:online\s+)?(?:supplement(?:ary|al)?\s+(?:information|materials?|appendix|data|figures?|tables?)|supporting\s+information|补充(?:材料|信息|数据|附录))/iu;
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const normalizeDrive = path => process.platform === 'win32' ? path.replace(/^[a-z]:/u, prefix => prefix.toUpperCase()) : path;
const portable = path => path.split(sep).join('/');
const byPath = (a, b) => pathKey(a) < pathKey(b) ? -1 : pathKey(a) === pathKey(b) ? 0 : 1;
const normalize = text => typeof text === 'string' ? text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : '';
const titlesOf = title => title && typeof title === 'object' && !Array.isArray(title) ? Object.values(title) : [title];
const normalizedTitles = title => titlesOf(title).map(normalize).filter(Boolean);
const doiKey = text => typeof text === 'string' ? (text.match(/10\.\d{4,9}\/[^\s<>"，。]+/iu)?.[0] ?? '').replace(/[.,;]+$/u, '').toLowerCase() : '';
const explicitDoi = text => {
  if (typeof text !== 'string') return '';
  const label = text.trim().toLowerCase().replace(/^https?:\/\/doi\.org\/|^doi\s*:\s*/u, '');
  return doiKey(label) === label ? label : '';
};
const sameBytes = (a, b) => a?.sha256 && a.sha256 === b?.sha256 && (b.byte_length === undefined || a.byte_length === b.byte_length);
const inside = (root, target) => {
  const tail = relative(root, target);
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail);
};
const physical = path => pathKey(realpathSync(path)) === pathKey(path) && !lstatSync(path).isSymbolicLink();
const fingerprint = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceFingerprint = sources => fingerprint(sources.map(({ index, path, original_path, sha256, byte_length }) =>
  [index, path, original_path, sha256, byte_length]));

function inputPath(root, input) {
  if (typeof input !== 'string' || !input.trim() || /[\x00-\x1f]/u.test(input)) fail('READING_INTAKE_PATH_INVALID');
  const path = input.trim().replace(/^(?:"(.+)"|“(.+)”|'(.+)'|‘(.+)’|`(.+)`)$/u, (_all, ...parts) => parts.slice(0, 5).find(value => value !== undefined));
  if (isAbsolute(path)) return normalizeDrive(resolve(path));
  if (!/^Clippings(?:[\\/]|$)/iu.test(path) || path.split(/[\\/]+/u).includes('..')) fail('READING_INTAKE_PATH_OUTSIDE_CLIPPINGS');
  return resolve(root, 'Clippings', ...path.split(/[\\/]+/u).slice(1));
}

function readDirectory(clips, directory) {
  if (!inside(clips, directory)) fail('READING_INTAKE_PATH_OUTSIDE_CLIPPINGS');
  if (!physical(clips) || !physical(directory) || !inside(realpathSync(clips), realpathSync(directory))) fail('READING_INTAKE_PATH_LINK');
  const result = { pdf: [], skipped_subdirectories: 0, skipped_docx: 0, skipped_other: 0 };
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) result.skipped_subdirectories++;
    else if (entry.isFile() && pdf.test(entry.name)) result.pdf.push(join(directory, entry.name));
    else if (entry.isFile() && document.test(entry.name)) result.skipped_docx++;
    else result.skipped_other++;
  }
  return result;
}

function scanError(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'path-missing';
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'path-unreadable';
  if (error.code === 'READING_INTAKE_PATH_OUTSIDE_CLIPPINGS') return 'outside-clippings';
  if (error.code === 'READING_INTAKE_PATH_LINK') return 'path-link';
  return 'path-invalid';
}

async function registryState(root) {
  try {
    return await readRegisteredSourceMatchMetadata({ vaultRoot: root, intake: true });
  } catch (error) {
    return { sources: [], rawSources: [], originals: [], associations: [], papers: [],
      diagnostics: [{ code: error.code ?? 'RF_SOURCE_MATCH_REGISTRATION_INVALID', ...(error.details ?? {}), global: true }] };
  }
}

function registrationMatches(root, source, registry) {
  const name = portable(relative(root, source.original_path));
  const linked = [...registry.associations, ...[...registry.sources, ...registry.rawSources].map(row => ({ ...row, role: 'main' }))];
  const other = registry.originals
    .filter(row => !linked.some(item => item.path === row.path))
    .map(row => ({ ...row, role: 'other-original' }));
  const matches = [];
  for (const row of [...linked, ...other]) {
    const samePath = pathKey(row.path) === pathKey(name);
    if (!samePath && !sameBytes(source, row)) continue;
    const basis = sameBytes(source, row) ? samePath ? 'path+sha256' : 'sha256' : 'path-drift';
    if (!matches.some(item => item.path === row.path && item.paper_id === row.paper_id && item.role === row.role)) {
      const availability = basis === 'path-drift' ? 'changed' : samePath ? 'current' : registeredFileStatus(root, row);
      matches.push({ path: row.path, paper_id: row.paper_id, role: row.role, basis, sha256: row.sha256, availability });
    }
  }
  return matches;
}

function registeredFileStatus(root, row) {
  const path = resolve(root, row.path);
  try {
    if (!inside(root, path) || !physical(path) || !lstatSync(path).isFile()) return 'unavailable';
    const bytes = readFileSync(path);
    return (row.byte_length === undefined || bytes.length === row.byte_length)
      && 'sha256:' + createHash('sha256').update(bytes).digest('hex') === row.sha256 ? 'current' : 'changed';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

/** Read a file's original and current registration using the same rules as discovery. */
export function identifyReadingIntakeSource({ vaultRoot, path, registry } = {}) {
  const [source] = identifyAll(vaultRoot, [normalizeDrive(resolve(path))], registry);
  return source;
}

function identifyAll(root, paths, registry) {
  const inspected = new Map(), bytes = new Map(), rows = [];
  for (const path of paths) {
    if (inspected.has(pathKey(path))) continue;
    try {
      const source = identifyReadingSourceOriginal({ vaultRoot: root, path, originals: registry.originals });
      const key = pathKey(source.original_path);
      if (inspected.has(key)) {
        inspected.set(pathKey(path), inspected.get(key));
        continue;
      }
      const index = rows.length + 1;
      inspected.set(key, index);
      inspected.set(pathKey(path), index);
      const matches = registrationMatches(root, source, registry);
      const byteKey = source.sha256 + ':' + source.byte_length;
      const duplicate_of = bytes.get(byteKey);
      if (!duplicate_of) bytes.set(byteKey, index);
      const exact = matches.filter(match => match.basis !== 'path-drift');
      const original = portable(relative(root, source.original_path));
      const unavailable = registry.diagnostics.some(item => item.global || item.affected_paths?.includes(original))
        || registry.diagnostics.length && exact.some(match => !match.paper_id);
      const status = matches.some(match => match.availability !== 'current') || unavailable ? 'registration-unavailable'
        : exact.some(match => match.role === 'main') ? 'registered-main'
        : exact.length ? 'registered-other-original' : duplicate_of ? 'duplicate-copy' : 'unmatched';
      rows.push({ index, ...source, status, matches, ...(duplicate_of ? { duplicate_of } : {}) });
    } catch (error) {
      const index = rows.length + 1;
      inspected.set(pathKey(path), index);
      rows.push({ index, path, status: 'unavailable', reason: error.code ?? 'READING_INTAKE_SOURCE_UNAVAILABLE',
        ...(error.details ? { details: error.details } : {}) });
    }
  }
  return rows;
}

/** Enumerate exactly the current directory layer and identify each candidate before grouping. */
export async function discoverReadingIntakeSources({ vaultRoot, inputs = [], attachmentCount = 0 } = {}) {
  if (attachmentCount) fail('READING_INTAKE_UPLOAD_REJECTED');
  if (!Array.isArray(inputs) || !isAbsolute(vaultRoot ?? '')) fail('READING_INTAKE_INPUT_INVALID');
  const root = realpathSync(normalizeDrive(vaultRoot)), clips = join(root, 'Clippings');
  const scans = [], candidates = [], errors = [];
  for (const input of inputs) {
    let path;
    try {
      path = inputPath(root, input);
      if (!document.test(path) && !inside(clips, path)) fail('READING_INTAKE_PATH_OUTSIDE_CLIPPINGS');
      let stat;
      try { stat = lstatSync(path); } catch (error) {
        if (document.test(path) && error.code === 'ENOENT') { candidates.push(path); continue; }
        throw error;
      }
      if (stat.isSymbolicLink()) fail('READING_INTAKE_PATH_LINK');
      if (stat.isDirectory()) {
        const { pdf: paths, ...skipped } = readDirectory(clips, path);
        candidates.push(...paths.sort(byPath));
        scans.push({ input, path: realpathSync(path), status: paths.length ? 'discovered' : 'empty-directory',
          pdf_count: paths.length, ...skipped });
      } else if (stat.isFile() && document.test(path)) candidates.push(path);
      else fail('READING_INTAKE_PATH_INVALID');
    } catch (error) {
      errors.push({ input, path, status: scanError(error), reason: error.code });
    }
  }
  const registry = await registryState(root);
  const sources = identifyAll(root, candidates, registry);
  const status = sources.length ? 'sources-discovered' : errors.length ? 'await-source-resolution' : scans.length ? 'empty-directory' : 'path-required';
  return { status, vault_root: root, sources, scans, errors, registry_diagnostics: registry.diagnostics,
    source_count: sources.length, fingerprint: sourceFingerprint(sources) };
}

const paperRef = (row, basis) => ({ path: row.path ?? row.pdf, paper_id: row.paper_id ?? row.paperId, basis,
  ...(row.availability ? { availability: row.availability } : {}) });

function similarTitle(a, b) {
  if (Math.min(a.length, b.length) < 20 || Math.min(a.length, b.length) / Math.max(a.length, b.length) < 0.85) return false;
  const grams = title => new Set(Array.from({ length: title.length - 2 }, (_, i) => title.slice(i, i + 3)));
  const left = grams(a), right = grams(b);
  return 2 * [...left].filter(gram => right.has(gram)).length / (left.size + right.size) >= 0.89;
}

/** Compare a main source against the current registered papers and the earlier accepted main sources. */
export function classifyReadingIntakePaper({ main, identity = {}, registry, earlierPapers = [] } = {}) {
  const byFile = (main.matches ?? []).filter(match => match.role === 'main' && match.basis !== 'path-drift');
  const doi = doiKey(identity.doi);
  const titles = normalizedTitles(identity.title);
  const paperId = identity.paperId;
  const registered = [...registry.sources, ...registry.rawSources];
  const byId = paperId ? registry.papers.find(row => row.paper_id === paperId) : null;
  const byDoi = doi ? registered.filter(row => doiKey(row.doi) === doi) : [];
  const byTitle = titles.length ? registered.filter(row => normalizedTitles(row.title).some(title => titles.includes(title))) : [];
  const titled = byTitle.filter(row => !doi || !doiKey(row.doi) || doiKey(row.doi) === doi);
  const exact = [...byFile.map(row => paperRef(row, row.basis)),
    ...(byId ? [paperRef(registered.find(row => row.paper_id === paperId) ?? byId, 'paper_id')] : []),
    ...byDoi.map(row => paperRef(row, 'doi')), ...titled.map(row => paperRef(row, 'title'))];
  const earlier = earlierPapers.flatMap(prior => {
    const basis = pathKey(prior.pdf) === pathKey(main.original_path) ? 'path'
      : sameBytes(main, prior.main) ? 'sha256'
      : doi && doiKey(prior.doi) === doi ? 'doi'
      : paperId && prior.paperId === paperId ? 'paper_id'
      : titles.length && normalizedTitles(prior.title).some(title => titles.includes(title)) ? 'title' : null;
    return basis ? [{ ...paperRef(prior, basis), ...(doi && doiKey(prior.doi) && doiKey(prior.doi) !== doi ? { conflict: true } : {}) }] : [];
  });
  const ids = new Set(exact.map(row => row.paper_id).filter(Boolean));
  const conflictingDoi = doi && byFile.some(file => registered.some(row => row.paper_id === file.paper_id && doiKey(row.doi) && doiKey(row.doi) !== doi));
  const unavailable = registry.vault_root && [...byDoi, ...titled, ...(byId ? registered.filter(row => row.paper_id === byId.paper_id) : [])]
    .filter(row => !byFile.some(file => file.path === row.path && file.availability === 'current'))
    .some(row => registeredFileStatus(registry.vault_root, row) !== 'current');
  if (main.status === 'registration-unavailable' || registry.diagnostics.some(row => row.global || row.paper_id && ids.has(row.paper_id))
    || ids.size > 1 || paperId && ids.size && !ids.has(paperId) || conflictingDoi || byTitle.length !== titled.length
    || unavailable || earlier.some(row => row.conflict)) return { status: 'await-identity-check', matches: [...exact, ...byTitle.map(row => paperRef(row, 'title')), ...earlier] };
  if (exact.length) return { status: 'already-registered', matches: exact };
  if (earlier.length) return { status: 'duplicate-paper', matches: earlier };
  const near = registered.filter(row => normalizedTitles(row.title).some(title => titles.some(candidate => similarTitle(title, candidate))));
  if (near.length) return { status: 'await-identity-check', matches: near.map(row => paperRef(row, 'similar-title')) };
  return { status: 'new-reading', matches: [] };
}

function verifiedUserSelection(confirmation, discovery) {
  if (confirmation === undefined) return null;
  if (!confirmation?.sessionID || !confirmation.messageID || typeof confirmation.text !== 'string'
    || confirmation.sourceFingerprint !== discovery.fingerprint) fail('READING_INTAKE_CONFIRMATION_INVALID');
  const groupLines = [], excluded = [];
  let deferUnassigned = false;
  for (const line of confirmation.text.trim().split(/[\n；;]+/u).map(line => line.trim())) {
    const group = /^(?:主文|论文)\s*[#＃]?(\d+)(?:\s*[，,]\s*(?:附件|补件)\s*([#＃0-9、,，\s]+))?$/u.exec(line);
    const exclude = /^排除\s*([#＃0-9、,，\s]+)$/u.exec(line);
    if (group) groupLines.push({ main: Number(group[1]), supplements: [...(group[2] ?? '').matchAll(/\d+/gu)].map(match => Number(match[0])) });
    else if (exclude) excluded.push(...[...exclude[1].matchAll(/\d+/gu)].map(match => Number(match[0])));
    else if (/^只处理已确认(?:的)?论文$/u.test(line)) deferUnassigned = true;
    else fail('READING_INTAKE_CONFIRMATION_INVALID');
  }
  if (new Set(groupLines.map(row => row.main)).size !== groupLines.length || new Set(excluded).size !== excluded.length
    || groupLines.some(row => new Set(row.supplements).size !== row.supplements.length)) fail('READING_INTAKE_CONFIRMATION_INVALID');
  return { groups: groupLines, excluded, deferUnassigned, session_id: confirmation.sessionID, message_id: confirmation.messageID,
    source_fingerprint: discovery.fingerprint, user_reply: confirmation.text };
}

const sameIndices = (a, b) => a.length === b.length && a.every(index => b.includes(index));
const previewPages = row => Array.isArray(row?.pages) ? row.pages : row ? [{ page: 1, text: row.header }] : [];

// Some supplements start directly with figures or methods. Require the title in the
// main text, a unique paired bibliographic filename and an independent supplement label.
function pairedTitle(main, attachment, title, doi, previews, sources) {
  if (!main.original_path || !attachment.original_path || !pdf.test(attachment.original_path)
    || dirname(main.original_path) !== dirname(attachment.original_path)
    || attachment.matches.length || sameBytes(main, attachment)) return false;
  const stem = row => basename(row.original_path).replace(/(?:_\d+)?\.pdf$/iu, '').toLowerCase();
  const name = stem(main);
  const prefix = normalize(/^.+? - \d{4} - (.+)$/u.exec(name)?.[1]);
  if (prefix.length < 32 || !normalize(title).startsWith(prefix) || stem(attachment) !== 's-' + name) return false;
  for (const other of sources.values()) {
    if (other.index !== main.index && other.original_path && stem(other) === name) return false;
  }
  const header = previews?.[attachment.index]?.header ?? '';
  if (!/\bsupplement(?:ary|al)?\s+(?:fig(?:ure)?s?|methods?|tables?|information|notes?|materials?|appendix|data)\b/iu.test(header)) return false;
  const cited = [...header.matchAll(/\b10\.\d{4,9}\/[^\s<>]+/giu)];
  return cited.every(([value]) => doi && doiKey(value) === doiKey(doi));
}

function groupEvidence(group, members, previews, explicit, confirmed, sources) {
  const { identity, doi, title, paperId } = group;
  const match = (member, term) => previewPages(previews?.[member.index]).some(page => normalize(page.text).includes(normalize(term)));
  const validTerm = term => typeof term === 'string' && normalize(term).length >= 8 && term.length <= 900;
  if (doi !== undefined && !explicitDoi(doi)
    || title !== undefined && (!titlesOf(title).length || !titlesOf(title).every(validTerm))
    || paperId !== undefined && !/^pap_[a-f0-9]{32}$/.test(paperId)) fail('READING_INTAKE_IDENTITY_INVALID', { main: group.main });
  if (!explicit && paperId !== undefined && !confirmed) fail('READING_INTAKE_IDENTITY_INVALID', { main: group.main, field: 'paperId' });
  if (identity !== undefined && !validTerm(identity)) fail('READING_INTAKE_GROUP_INVALID', { main: group.main });
  const main = members[0];
  const mainPreview = previews?.[main.index];
  if (!confirmed && (!explicit || group.bareSingle) && (supplementHeading.test(mainPreview?.header ?? '')
    || group.requireMainPreview && !mainPreview?.header)) return null;
  if (!explicit && (doi && !match(main, doiKey(doi)) || title && !titlesOf(title).some(value => match(main, value))
    || identity && !match(main, identity))) return null;
  const inferred = explicitDoi(identity);
  const detected = mainPreview?.doi && match(main, mainPreview.doi) ? doiKey(mainPreview.doi) : '';
  const detectedTitle = validTerm(mainPreview?.title) && match(main, mainPreview.title) ? mainPreview.title : undefined;
  const selectedDoi = doi || inferred || detected;
  const selectedTitle = title || (identity && !inferred ? identity : detectedTitle);
  const paired = [];
  if (!explicit && !confirmed) {
    if (!identity) return null;
    const registered = main.matches.filter(row => row.role === 'main' && row.availability === 'current' && row.paper_id);
    for (const member of members.slice(1)) {
      if (match(member, identity)) continue;
      if (registered.length === 1 && member.matches.some(row => row.role === 'other-original'
        && row.availability === 'current' && row.paper_id === registered[0].paper_id)) continue;
      if (inferred || !pairedTitle(main, member, identity, selectedDoi, previews, sources)) return null;
      paired.push(member.index);
    }
  }
  return { ...(selectedDoi ? { doi: selectedDoi } : {}), ...(selectedTitle ? { title: selectedTitle } : {}),
    ...(paperId ? { paperId } : {}), identity_evidence: {
      basis: confirmed ? 'user-confirmed' : explicit ? 'explicit' : paired.length ? 'paired-title' : 'source-pages',
      ...(paired.length ? { paired_supplements: paired } : {}),
      ...(confirmed ? { confirmation: confirmed } : {}),
      ...(identity ? { identity } : {}),
      sources: members.map(member => ({ index: member.index, sha256: member.sha256,
        pages: previewPages(previews?.[member.index]).filter(row => Number.isSafeInteger(row.page) && row.page > 0 && row.text)
          .map(row => row.page) })),
    } };
}

/** Resolve confirmed paper groups and give every discovered source a disposition. No directory is rescanned here. */
export async function resolveReadingIntakeScope({
  vaultRoot, discovery, groups = [], excluded = [], deferUnassigned = false, previews, confirmation, explicitGroups = false,
} = {}) {
  const root = realpathSync(normalizeDrive(vaultRoot));
  if (root !== discovery?.vault_root || !Array.isArray(discovery.sources) || !Array.isArray(groups) || !Array.isArray(excluded)
    || discovery.fingerprint !== sourceFingerprint(discovery.sources)) fail('READING_INTAKE_DISCOVERY_INVALID');
  const registry = await registryState(root);
  const confirmationEvidence = verifiedUserSelection(confirmation, discovery);
  if (!explicitGroups && (excluded.some(index => !confirmationEvidence?.excluded.includes(index)) || deferUnassigned && !confirmationEvidence?.deferUnassigned)) {
    fail('READING_INTAKE_CONFIRMATION_REQUIRED');
  }
  if (confirmationEvidence) {
    const supplied = new Map(groups.map(group => [group?.main, group]));
    for (const confirmed of confirmationEvidence.groups) {
      const prior = supplied.get(confirmed.main);
      if (prior && (!Array.isArray(prior.supplements) || !sameIndices(prior.supplements, confirmed.supplements))) {
        fail('READING_INTAKE_CONFIRMATION_CONFLICT', { main: confirmed.main });
      }
      if (!prior) groups = [...groups, confirmed];
    }
    excluded = [...new Set([...excluded, ...confirmationEvidence.excluded])];
    deferUnassigned ||= confirmationEvidence.deferUnassigned;
  }
  const sources = new Map();
  for (const [offset, source] of discovery.sources.entries()) {
    if (source.index !== offset + 1 || sources.has(source.index) || !isAbsolute(source.path)) fail('READING_INTAKE_DISCOVERY_INVALID');
    if (!source.sha256) { sources.set(source.index, source); continue; }
    const [current] = identifyAll(root, [source.path], registry);
    if (!sameBytes(current, source) || current.original_path !== source.original_path) fail('READING_INTAKE_SOURCE_CHANGED', { index: source.index, path: source.path });
    const preview = previews?.[source.index];
    if (preview && (preview.path !== current.path || preview.sha256 !== current.sha256)) {
      fail('READING_INTAKE_PREVIEW_SOURCE_CHANGED', { index: source.index, path: source.path });
    }
    sources.set(source.index, { ...current, index: source.index, duplicate_of: source.duplicate_of });
  }
  const decisions = [], papers = [], mains = new Set(), used = new Set(), skipped = new Set(excluded);
  if (skipped.size !== excluded.length || excluded.some(index => !sources.has(index))) fail('READING_INTAKE_GROUP_INVALID');
  for (const group of groups) {
    if (!group || !Array.isArray(group.supplements) || mains.has(group.main)) fail('READING_INTAKE_GROUP_INVALID');
    mains.add(group.main);
  }
  for (const group of groups) {
    const indices = [group.main, ...group.supplements], members = indices.map(index => sources.get(index));
    if (indices.some(index => !sources.has(index) || skipped.has(index)) || group.supplements.some(index => mains.has(index))
      || new Set(indices).size !== indices.length || !pdf.test(members[0].path)) fail('READING_INTAKE_GROUP_INVALID', { main: group.main });
    indices.forEach(index => used.add(index));
    const confirmed = confirmationEvidence?.groups.some(item => item.main === group.main && sameIndices(item.supplements, group.supplements))
      ? { session_id: confirmationEvidence.session_id, message_id: confirmationEvidence.message_id, source_fingerprint: confirmationEvidence.source_fingerprint,
        user_reply: confirmationEvidence.user_reply } : undefined;
    const evidence = groupEvidence(group, members, previews, explicitGroups, confirmed, sources);
    const allPresent = members.every(row => row.sha256);
    const sharedAllowed = group.supplements.every(index => groups.filter(other => other.supplements.includes(index)).length === 1 || confirmed || explicitGroups);
    const registrationIssue = members.slice(1).find(row => row.status === 'registration-unavailable');
    const roleConflict = members.slice(1).find(row => groups.some(other => other.main !== group.main && sameBytes(row, sources.get(other.main))));
    const decision = !allPresent ? { status: 'source-unavailable', sources: members.filter(row => !row.sha256).map(row => row.index) }
      : registrationIssue ? { status: 'await-identity-check', sources: [registrationIssue.index], matches: registrationIssue.matches }
      : roleConflict ? { status: 'await-identity-check', sources: [roleConflict.index], reason: 'inconsistent-source-role' }
      : !evidence || !sharedAllowed ? { status: 'await-source-grouping' }
      : classifyReadingIntakePaper({ main: members[0], identity: evidence, registry, earlierPapers: papers });
    const item = { main: group.main, supplements: group.supplements, ...decision };
    if (decision.status === 'already-registered') item.new_supplements = members.slice(1).filter(row => !row.matches.length).map(row => row.index);
    decisions.push(item);
    if (decision.status === 'new-reading') {
      const uniqueAttachments = members.slice(1).filter((row, i, rows) => !sameBytes(row, members[0])
        && rows.findIndex(other => sameBytes(row, other)) === i);
      const duplicates = members.slice(1).filter(row => !uniqueAttachments.includes(row));
      if (duplicates.length) item.duplicate_supplements = duplicates.map(row => row.index);
      papers.push({ pdf: members[0].original_path, supplements: uniqueAttachments.map(row => row.original_path), main_index: group.main,
        ...evidence, groupingHashes: [members[0], ...uniqueAttachments].map(row => row.sha256), main: members[0] });
    }
  }
  const pending = decisions.filter(row => !['new-reading', 'already-registered', 'duplicate-paper'].includes(row.status));
  const unresolved = new Set(pending.flatMap(row => [row.main, ...row.supplements]));
  const dispositions = [...sources.values()].map(row => {
    const associated = decisions.filter(item => item.main === row.index || item.supplements.includes(row.index));
    return { index: row.index, status: skipped.has(row.index) ? 'excluded'
      : unresolved.has(row.index) ? 'undecided'
      : associated.length && associated.every(item => item.duplicate_supplements?.includes(row.index)) ? 'duplicate-copy'
      : used.has(row.index) ? 'grouped'
      : row.duplicate_of && used.has(row.duplicate_of) ? 'duplicate-copy' : 'undecided',
    ...(associated.length ? { groups: associated.map(item => item.main) } : {}) };
  });
  const undecided = dispositions.filter(row => row.status === 'undecided').length;
  const mode = !deferUnassigned && (undecided || discovery.errors?.length) ? 'pending'
    : papers.length > 1 ? 'batch' : papers.length === 1 ? 'single' : 'none';
  return { status: mode === 'pending' ? 'await-source-resolution' : mode === 'none' ? 'no-new-reading' : 'grouped',
    mode, paper_count: papers.length, papers: papers.map(({ main, ...row }) => row), decisions, dispositions,
    source_count: sources.size, registry_diagnostics: registry.diagnostics, errors: discovery.errors ?? [],
    counts: { new_reading: papers.length, already_registered: decisions.filter(row => row.status === 'already-registered').length,
      duplicate_papers: decisions.filter(row => row.status === 'duplicate-paper').length, excluded: skipped.size,
      pending_groups: pending.length, undecided } };
}

/** Resolve the intake manifest before selecting the single or multi-paper preparation route. */
export async function prepareReadingIntakeSelection({ byMain, defaults, origin, batchId, ...selection } = {}) {
  const scope = await resolveReadingIntakeScope(selection);
  if (scope.status !== 'grouped') return { ...scope, preparation: null };
  const { prepareSingleReading, prepareReadingBatch } = await import('./reading-batch.mjs');
  const papers = scope.papers.map(({ main_index, ...paper }) => ({ ...byMain?.[main_index], ...paper }));
  const input = { vaultRoot: selection.vaultRoot, defaults, origin };
  const preparation = scope.mode === 'single' ? await prepareSingleReading({ ...input, paper: papers[0] })
    : await prepareReadingBatch({ ...input, batchId, papers });
  return { ...scope, preparation };
}
