import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readCandidateRendering } from './reading-candidate-rendering.mjs';
import { fingerprintV3Json } from './semantic-package-validator.mjs';

const profile = 'reading-eval-output-registration-1.0';
const sha256 = /^sha256:[a-f0-9]{64}$/u;
const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/iu.test(value);
const registrationDirectory = 'eval-output-registrations';
const referencesImage = /[^\s/<>"'\x00-\x1f\\]+\.(?:png|jpe?g|webp|gif|tiff?|bmp|svg)\b/giu;
const parseImage = /^images\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:png|jpe?g|webp|gif|tiff?|bmp|svg)$/iu;
const sourceExtension = /\.(?:pdf|docx?|xlsx?|pptx?)$/iu;
const contentList = 'content_list.json';
const middleJson = 'middle_json.json';
const fingerprint = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const pathKey = value => value.normalize('NFC').toLowerCase();
const modeEnabled = setup => setup?.eval_retention?.profile === 'reading-eval-retention-1.0'
  && ['automatic', 'preview'].includes(setup.eval_retention.mode);
const inside = (root, path) => {
  const child = relative(root, path);
  return !!child && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
};

async function physical(path, type) {
  try {
    const stat = await lstat(path);
    if (await realpath(path) !== path || stat.isSymbolicLink()
      || !(type === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) return null;
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function boundContext({ repoRoot, runRoot, runId, setup }) {
  if (!modeEnabled(setup) || !identifier(runId) || !isAbsolute(repoRoot ?? '') || resolve(repoRoot) !== repoRoot
    || !isAbsolute(runRoot ?? '') || resolve(runRoot) !== runRoot || !inside(repoRoot, runRoot)
    || setup.paths?.runRoot !== runRoot || setup.knowledge_registry?.vault_root !== repoRoot) return null;
  return {
    repoRoot, runRoot, runId,
    driver: join(runRoot, 'control', registrationDirectory),
    preview: join(repoRoot, 'Eval', 'apa-v3', 'reading', runId),
    parse: join(repoRoot, 'Eval', 'apa-v3', 'parse', runId),
  };
}

function relativeOutputPath(path) {
  return typeof path === 'string' && path.isWellFormed() && !/[\\\x00-\x1f\x7f<>:"|?*#%]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/u.test(part)
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}

function normalizedInventory(outputRoot, rows, kind) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const paths = new Set();
  const files = [];
  for (const row of rows) {
    if (!relativeOutputPath(row?.path) || paths.has(pathKey(row.path))
      || !Number.isSafeInteger(row.byte_length) || row.byte_length < 0) return null;
    const digest = kind === 'preview' ? 'sha256:' + row.sha256 : row.sha256;
    if (!sha256.test(digest ?? '')) return null;
    paths.add(pathKey(row.path));
    files.push({ path: join(outputRoot, row.path), local: row.path, sha256: digest, byte_length: row.byte_length });
  }
  return files;
}

async function immutableRecord(ctx, name, body) {
  if (!await physical(ctx.repoRoot, 'directory')) return { status: 'retained', reason: 'vault-path-unverified' };
  let directory = ctx.repoRoot;
  for (const part of relative(ctx.repoRoot, ctx.driver).split(sep)) {
    directory = join(directory, part);
    try { await mkdir(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!await physical(directory, 'directory')) return { status: 'retained', reason: 'registration-path-unverified' };
  }
  const destination = join(ctx.driver, name);
  const envelope = { profile, run_id: ctx.runId, ...body };
  const bytes = Buffer.from(JSON.stringify({ fingerprint: fingerprintV3Json(envelope), data: envelope }) + '\n');
  const temporary = join(ctx.driver, randomUUID() + '.tmp');
  await writeFile(temporary, bytes, { flag: 'wx' });
  try {
    try { await link(temporary, destination); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    await unlink(temporary);
  }
  return await physical(destination, 'file') && (await readFile(destination)).equals(bytes)
    ? { status: 'registered', path: destination }
    : { status: 'retained', reason: 'registration-conflict', path: destination };
}

async function recordAt(ctx, name) {
  const path = join(ctx.driver, name);
  if (!await physical(path, 'file')) return null;
  try {
    const row = JSON.parse(await readFile(path, 'utf8'));
    return row.data?.profile === profile && row.data?.run_id === ctx.runId
      && row.fingerprint === fingerprintV3Json(row.data) ? row.data : null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error.code === 'ENOENT') return null;
    throw error;
  }
}

function revisionRoot(ctx, revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  return revision === 1 ? ctx.preview : ctx.preview + '-r' + revision;
}

/** Make a producer receipt only when the configured renderer creates a preview. */
export async function registerEvalPreviewOutput({ outputRoot, revision, inventory, setup, ...options }) {
  const ctx = boundContext({ ...options, setup });
  if (!ctx || setup.paths.candidateRoot !== ctx.preview || outputRoot !== revisionRoot(ctx, revision)) return { status: 'excluded' };
  if (!normalizedInventory(outputRoot, inventory, 'preview') || !await physical(outputRoot, 'directory')) {
    return { status: 'retained', reason: 'preview-inventory-unverified' };
  }
  return immutableRecord(ctx, 'preview-' + revision + '.json', { kind: 'preview', outputRoot, revision, inventory });
}

function parserInventory(ctx, packet, observed, sourceId) {
  const outputRoot = sourceId === null ? ctx.parse : join(ctx.parse, sourceId);
  if (packet?.run_id !== ctx.runId || packet.allowed_output_root !== outputRoot || packet.backend?.identity !== 'current-mineru'
    || observed?.run_id !== ctx.runId || observed.port !== 'current-mineru' || observed.output_path !== outputRoot
    || observed.parser_version !== packet.backend.version || !isAbsolute(packet.source?.path ?? '')
    || !sha256.test(packet.source.sha256 ?? '') || !Number.isSafeInteger(packet.source.byte_length) || packet.source.byte_length < 0
    || typeof packet.user_approval_id !== 'string' || !packet.user_approval_id) return null;
  const files = normalizedInventory(outputRoot, observed.output_inventory, 'parse');
  return files?.some(row => row.local === contentList) ? files : null;
}

/** Bind the MinerU output receipt directly at either configured parser entry. */
export async function registerEvalParserOutput({ setup, packet, observed, sourceId = null, ...options }) {
  const ctx = boundContext({ ...options, setup });
  if (!ctx) return { status: 'excluded', reason: 'eval-retention-not-bound' };
  if (setup.paths.parseRoot !== ctx.parse) return { status: 'excluded', reason: 'parse-root-outside-eval-retention' };
  if (!(sourceId === null || identifier(sourceId)) || setup.intake_profile === 'reading-preparse-1.0'
    && (sourceId === null || packet?.source_id !== sourceId)) {
    return { status: 'retained', reason: 'parser-source-scope-unverified' };
  }
  if (!parserInventory(ctx, packet, observed, sourceId) || !await physical(packet.allowed_output_root, 'directory')) {
    return { status: 'retained', reason: 'parser-inventory-unverified' };
  }
  const name = sourceId === null ? 'parse.json' : 'parse-' + sourceId + '.json';
  return immutableRecord(ctx, name, { kind: 'parse', sourceId, packet, observed });
}

async function exactBytes(row, returnBytes = false) {
  const before = await physical(row.path, 'file');
  if (!before || before.size !== row.byte_length) return null;
  try {
    let bytes, digest;
    if (returnBytes) {
      bytes = await readFile(row.path);
      digest = fingerprint(bytes);
    } else {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(row.path)) hash.update(chunk);
      digest = 'sha256:' + hash.digest('hex');
    }
    const after = await physical(row.path, 'file');
    if (!after || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || digest !== row.sha256) return null;
    return returnBytes ? bytes : true;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Verify a complete producer inventory before consuming any of its files. */
export async function verifyMineruOutputInventory(outputRoot, inventory) {
  const invalid = path => {
    throw Object.assign(new Error('READING_PREPARSE_OUTPUT_INVALID'), { code: 'READING_PREPARSE_OUTPUT_INVALID', details: { path } });
  };
  const files = normalizedInventory(outputRoot, inventory, 'parse');
  if (!files || !await physical(outputRoot, 'directory')) invalid(outputRoot);
  const listed = new Map(files.map(row => [row.path, row]));
  const actual = new Set();
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && await physical(path, 'directory')) await visit(path);
      else if (entry.isFile() && listed.has(path)) actual.add(path);
      else invalid(path);
    }
  }
  await visit(outputRoot);
  const projections = new Map();
  for (const row of files) {
    const projection = row.local === contentList || row.local === middleJson;
    const bytes = actual.has(row.path) && await exactBytes(row, projection);
    if (!bytes) invalid(row.path);
    if (projection) {
      try { projections.set(row.local, JSON.parse(bytes)); } catch { invalid(row.path); }
    }
  }
  const content = projections.get(contentList);
  const middle = projections.get(middleJson);
  if (!Array.isArray(content)) invalid(join(outputRoot, contentList));
  if (!middle || typeof middle !== 'object' || Array.isArray(middle)) invalid(join(outputRoot, middleJson));
  for (const projection of [content, middle]) {
    const values = [projection];
    while (values.length) {
      const value = values.pop();
      if (!value || typeof value !== 'object') continue;
      for (const [key, child] of Object.entries(value)) {
        if (['image_path', 'img_path'].includes(key) && typeof child === 'string' && child
          && (!relativeOutputPath(child) || !parseImage.test(child) || !listed.has(join(outputRoot, child)))) {
          invalid(join(outputRoot, child));
        }
        values.push(child);
      }
    }
  }
  return { content };
}

function imageReferences(data, references) {
  const pending = [data];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const child of value) pending.push(child);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'content_base64' && typeof child === 'string') {
          try { pending.push(JSON.parse(Buffer.from(child, 'base64').toString('utf8'))); }
          catch (error) { if (!(error instanceof SyntaxError)) throw error; return false; }
        } else pending.push(key, child);
      }
    } else if (typeof value === 'string') {
      for (const match of value.matchAll(referencesImage)) references.add(pathKey(match[0]));
    }
  }
  return true;
}

function candidateFile(files, retained, row, kind, reason) {
  const { path, sha256, byte_length } = row;
  if (reason) retained.push({ path, kind, reason });
  else files.push({ path, kind, sha256, byte_length });
}

/** Report verified producer-owned files. This function never changes the vault. */
export async function registeredEvalOutputs({ repoRoot, runRoot, runId, controller, checkpoint, protectedPaths = [] } = {}) {
  const files = [], retained = [];
  const runControl = controller?.prepared?.runControl;
  const setup = runControl?.reading_first_binding?.configured_setup;
  const ctx = boundContext({ repoRoot, runRoot, runId, setup });
  if (!ctx || runControl.run_id !== runId || !await physical(runRoot, 'directory')) return { files, retained };
  const protectedKeys = new Set(protectedPaths.filter(path => isAbsolute(path)).map(path => pathKey(resolve(path))));
  const signaled = (path, kind, reason) => retained.push({ path, kind, reason });
  const previewHistory = checkpoint?.state?.candidateInventories;
  if (setup.paths.candidateRoot === ctx.preview && checkpoint?.state?.status === 'reading_complete' && Array.isArray(previewHistory)) {
    for (const preview of previewHistory) {
      const outputRoot = revisionRoot(ctx, preview.revision);
      if (!outputRoot || preview.outputRoot !== outputRoot) continue;
      const saved = await recordAt(ctx, 'preview-' + preview.revision + '.json');
      const owned = normalizedInventory(outputRoot, preview.inventory, 'preview');
      if (!owned || saved?.kind !== 'preview' || saved.outputRoot !== outputRoot || saved.revision !== preview.revision
        || !Array.isArray(saved.inventory) || fingerprintV3Json(saved.inventory) !== fingerprintV3Json(preview.inventory)) {
        signaled(outputRoot, 'preview', 'preview-registration-unverified');
        continue;
      }
      // Keep the independent reviewed rendering that reproduces the candidate.
      try {
        readCandidateRendering(runRoot, preview.rendering_ref);
        if (preview.content_ref?.sha256 !== preview.presentation_fingerprint) throw new Error('reviewed content binding');
        readCandidateRendering(runRoot, preview.content_ref);
      } catch {
        signaled(outputRoot, 'preview', 'reviewed-rendering-unavailable');
        continue;
      }
      let drift;
      for (const row of owned) {
        if (!await exactBytes(row)) { drift = row.path; break; }
      }
      if (drift) {
        signaled(drift, 'preview', 'preview-inventory-drift');
        continue;
      }
      for (const row of owned) {
        const protectedSource = /^(?:Clippings|Raw)\//iu.test(row.local) || sourceExtension.test(row.local);
        candidateFile(files, retained, row, 'preview', protectedSource ? 'source-document'
          : protectedKeys.has(pathKey(row.path)) ? 'consumer-reference' : null);
      }
    }
  } else if (setup.paths.candidateRoot === ctx.preview) {
    signaled(ctx.preview, 'preview', 'completed-preview-inventory-unavailable');
  }
  if (setup.paths.parseRoot === ctx.parse) {
    const sources = controller.prepared.scientificInput?.sources ?? [];
    const sourceIds = [...new Set(sources.map(source => source.id).filter(identifier))];
    const projectionReferences = new Set();
    const acceptedReferencesVerified = imageReferences(controller, projectionReferences)
      && imageReferences(checkpoint, projectionReferences);
    const parsedScopes = [];
    for (const sourceId of [null, ...sourceIds]) {
      const name = sourceId === null ? 'parse.json' : 'parse-' + sourceId + '.json';
      const saved = await recordAt(ctx, name);
      if (!saved) continue;
      const { packet, observed } = saved;
      const owned = saved.kind === 'parse' && saved.sourceId === sourceId && parserInventory(ctx, packet, observed, sourceId);
      if (!owned || packet.user_approval_id !== runControl.reading_first_binding.authorization_id
        || !sources.some(source => (sourceId === null || source.id === sourceId)
          && source.path === packet.source.path && source.sha256 === packet.source.sha256 && source.byte_length === packet.source.byte_length)) {
        signaled(join(ctx.driver, name), 'parse', 'parser-source-scope-unverified');
        continue;
      }
      const projections = [contentList, middleJson].map(path => owned.find(row => row.local === path));
      let complete = true;
      for (const projection of projections) {
        const bytes = projection && await exactBytes(projection, true);
        if (!bytes) { complete = false; break; }
        try { complete = imageReferences(JSON.parse(bytes.toString('utf8')), projectionReferences); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; complete = false; break; }
        if (!complete) break;
      }
      parsedScopes.push({ sourceId, owned, complete });
    }
    if (!parsedScopes.length) signaled(ctx.parse, 'parse', 'parser-ownership-inventory-unavailable');
    const sameParserLayout = parsedScopes.some(scope => scope.sourceId === null)
      ? parsedScopes.length === 1 && sources.length === 1
      : parsedScopes.length === sourceIds.length && sourceIds.length === sources.length;
    const projectionsComplete = acceptedReferencesVerified && sameParserLayout && parsedScopes.every(scope => scope.complete);
    for (const { owned } of parsedScopes) {
      for (const row of owned) {
        let reason = 'parser-evidence';
        if (parseImage.test(row.local) && !sourceExtension.test(row.local)) {
          if (!projectionsComplete) reason = 'parser-reference-scope-unverified';
          else if (projectionReferences.has(pathKey(basename(row.path)))) reason = 'parser-locator-reference';
          else if (protectedKeys.has(pathKey(row.path))) reason = 'consumer-reference';
          else reason = await exactBytes(row) ? null : 'parser-image-drift';
        }
        candidateFile(files, retained, row, 'parse', reason);
      }
    }
  }
  return { files, retained };
}
