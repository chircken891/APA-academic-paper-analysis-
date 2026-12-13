import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = fileURLToPath(import.meta.url);
const projectModule = (root, name) => import(pathToFileURL(join(root, 'scripts', name)).href);
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const validID = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
async function optional(path) {
  try { return await readJson(path); } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}
// Install a complete JSON record exactly once, even across competing host processes.
async function record(path, value) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(value), { flag: 'wx' });
  try { await link(tmp, path); return true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
  finally { await unlink(tmp); }
}
function jobDirectory(root, runId) {
  if (!validID(runId)) fail('APA_PREPARE_RUN_ID_INVALID');
  return join(root, '.tmp', 'opencode-apa-prepare', runId);
}
async function fileFingerprint(path) {
  const hash = createHash('sha256');
  let length = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk); length += chunk.length; }
  return { sha256: 'sha256:' + hash.digest('hex'), byte_length: length };
}

// Only completed MinerU prose blocks participate. Ambiguous and other languages
// remain unresolved. A Latin alphabet alone does not establish English.
export function parserLanguage(content) {
  if (!Array.isArray(content)) return null;
  let han = 0, latin = 0;
  const english = new Set();
  for (const block of content.flat(1)) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    const text = block.text;
    han += (text.match(/\p{Script=Han}/gu) ?? []).length;
    latin += (text.match(/\p{Script=Latin}/gu) ?? []).length;
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return null;
    for (const match of text.matchAll(/\b(the|and|from|with|that|were|was|this|these|which|for|of|are|our|we)\b/gi)) english.add(match[0].toLowerCase());
  }
  if (han >= 30 && han * 3 > latin) return 'zh-CN';
  if (latin >= 60 && english.size >= 4 && han * 10 < latin) return 'en';
  return null;
}

export function resolveMainLanguage({language, frozenLanguage, confirmedLanguage, firstPageHint}) {
  if (frozenLanguage && language && language !== frozenLanguage) fail('APA_BATCH_SOURCE_LANGUAGE_CONFLICT');
  const selected = language ?? frozenLanguage ?? confirmedLanguage;
  if (['en','zh-CN'].includes(selected)) return {sourceLanguage:selected};
  return {status:'source-language-required', ...(firstPageHint ? {first_page_hint:firstPageHint} : {}),
    reason:'正式解析未能确定原文语言。请核对本篇主文与已有首页依据，仍有歧义再请用户确认。'};
}

async function sourceInputs(root, paths, codeRoot) {
  const { readRegisteredSourceMatchMetadata, prepareReadingSources, findClippingsByHash } =
    await projectModule(codeRoot, 'v3/reading-source-policy.mjs');
  const registry = await readRegisteredSourceMatchMetadata({ vaultRoot: root });
  const sources = [];
  for (const [index, path] of paths.entries()) {
    if (!isAbsolute(path) || !(index === 0 ? /\.pdf$/i : /\.(pdf|docx)$/i).test(path) || !(await lstat(path)).isFile()) fail('APA_PDF_PATH_REQUIRED');
    const file = await realpath(path);
    const id = index === 0 ? 'paper' : 'supplement-' + index;
    const info = { id, path: file, ...await fileFingerprint(file) };
    const known = [...registry.sources, ...registry.rawSources, ...registry.originals].find(row => row.sha256 === info.sha256);
    if (known) return { status: 'already-read', source: known.path, basis: 'sha256' };
    sources.push(info);
  }
  const clips = join(root, 'Clippings');
  for (const source of sources) {
    const local = relative(clips, source.path);
    if (!isAbsolute(local) && !local.startsWith('..' + sep) && local !== '..') continue;
    // Keep the existing same-name conflict check. A uniquely byte-identical
    // original elsewhere in Clippings is also admissible on first registration.
    let sameName;
    try { sameName = await lstat(join(clips, basename(source.path))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!sameName) {
      const hits = findClippingsByHash({ vaultRoot: root, ...source });
      if (hits.length === 1) registry.originals.push({ path: hits[0], sha256: source.sha256, byte_length: source.byte_length });
    }
  }
  const { scientificInput, source_locations } = prepareReadingSources({ repoRoot: root, scientificInput: { sources }, sourceMatchMetadata: registry });
  return { sources: scientificInput.sources, locations: source_locations };
}

async function parseJob(root, runId) {
  const dir = jobDirectory(root, runId);
  const job = await readJson(join(dir, 'request.json'));
  if (!await record(join(dir, 'started.json'), { pid: process.pid })) return;
  try {
    const codeRoot = job.codeRoot ?? root;
    const { checkMineruRuntime } = await projectModule(codeRoot, 'lib/mineru-runtime.mjs');
    const { createCurrentMineruBaselinePort } = await projectModule(codeRoot, 'v3/phase21-runner.mjs');
    const { fingerprintReadingFirst } = await projectModule(codeRoot, 'v3/reading-first-runtime.mjs');
    const runtime = await checkMineruRuntime({ vaultRoot: root, ...job.parser });
    if (!runtime.ok) fail('APA_MINERU_' + runtime.reason);
    const configuration = { formula: true, pipeline: 'pipeline', table: true, runtime_selection: job.parser };
    const port = createCurrentMineruBaselinePort({ vaultRoot: root, modelFreeParser: true, readOnlySources: job.locations });
    const artifacts = [], outputRegistrations = [];
    for (const source of job.sources) {
      const { path, sha256, byte_length } = source;
      const output = join(job.parseRoot, source.id);
      const packet = {
        run_id: runId, user_approval_id: job.authorizationId, intended_evidence_tier: 'local_dispatch',
        source: { path, sha256, byte_length }, instruction_fingerprint: sha(Buffer.from(job.activation)),
        configuration_fingerprint: fingerprintReadingFirst(configuration), allowed_output_root: output,
        backend: { identity: 'current-mineru', version: runtime.version, runtime_configuration_version: runtime.configVersion, configuration },
        endpoint: { value: null, egress: 'denied', retention: 'local_only' },
        host_action_scope: { action: 'run_current_mineru', permitted_result_fields: ['parser_version', 'output_inventory'] },
        expected_resource_fields: ['elapsed_ms'], requested_model: null, observed_model: 'unknown',
        estimate: { value: 1, unit: 'runs' }, approved_budget_cap: { value: 1, unit: 'runs' }, retry_allowance: 0,
      };
      const observed = await port.run(packet);
      await record(join(dir, source.id + '-parser-receipt.json'), { packet, observed });
      // Frozen plugin snapshots from before Eval retention have no producer registration module.
      const retentionCode = join(codeRoot, 'scripts', 'v3', 'reading-eval-policy.mjs');
      try {
        if ((await lstat(retentionCode)).isFile()) {
          const { evalRetentionPolicy } = await projectModule(codeRoot, 'v3/reading-eval-policy.mjs');
          const { registerEvalParserOutput } = await projectModule(codeRoot, 'v3/reading-eval-outputs.mjs');
          const setup = { eval_retention: evalRetentionPolicy(root), knowledge_registry: { vault_root: root },
            paths: { runRoot: job.runRoot, parseRoot: job.parseRoot } };
          const registration = await registerEvalParserOutput({ repoRoot: root, runRoot: job.runRoot,
            runId, setup, packet, observed, sourceId: source.id });
          outputRegistrations.push({ source_id: source.id, ...registration });
        }
      } catch (error) {
        if (!(error.code === 'ENOENT' && error.path === retentionCode)) {
          outputRegistrations.push({ source_id: source.id, status: 'retained', reason: error.code ?? 'parser-registration-failed' });
        }
      }
      const text = observed.output_inventory.find(item => item.path === 'content_list.json');
      if (!text) fail('APA_MINERU_CONTENT_LIST_MISSING');
      artifacts.push({ sourceID: source.id, path: source.id + '/' + text.path, sha256: text.sha256 });
    }
    const main = join(job.parseRoot, artifacts[0].path);
    const language = parserLanguage(await readJson(main));
    await record(join(dir, 'result.json'), { status: 'complete', artifacts, language,
      ...(outputRegistrations.length ? { eval_output_registrations: outputRegistrations } : {}) });
  } catch (error) {
    await record(join(dir, 'result.json'), { status: 'parse-failed', reason: String(error.code ?? error.message).slice(0, 500) });
  }
}

async function prepare(root, input) {
  if (!validID(input.runId) || !input.sessionID || !input.activationMessageID || !Array.isArray(input.paths)) fail('APA_PREPARE_IDENTITY_REQUIRED');
  if (!input.paths.length) return { status: 'path-required' };
  const dir = jobDirectory(root, input.runId);
  const saved = await optional(join(dir, 'request.json'));
  const activation = JSON.stringify([input.sessionID, input.activationMessageID, input.paths]);
  if (saved && activation !== saved.activation) fail('APA_PREPARE_ASSOCIATION_CONFLICT');
  let job = saved;
  const codeRoot = input.codeRoot ?? root;
  if (codeRoot !== root && (!/^[a-f0-9]{64}$/.test(basename(codeRoot)) ||
    codeRoot !== join(root, '.runtime', 'apa-code', basename(codeRoot)) || await realpath(codeRoot) !== codeRoot)) fail('APA_BATCH_CODE_ROOT_INVALID');
  if (!job) {
    try { await lstat(join(root, 'scripts', 'v3', 'reading-session-cli.mjs')); }
    catch (e) { if (e.code === 'ENOENT') return { status: 'setup-required', reason: 'APA_PROJECT_REQUIRED' }; throw e; }
    const identified = await sourceInputs(root, input.paths, codeRoot);
    if (identified.status) return identified;
    const { inspectApaConfig } = await projectModule(codeRoot, 'lib/apa-config.mjs');
    const config = inspectApaConfig({ repoRoot: root, hostProfile: input.hostProfile });
    if (input.configurationFingerprint && input.configurationFingerprint !== config.fingerprint) fail('APA_BATCH_CONFIGURATION_CHANGED');
    if (!config.ready || config.host_check?.host === 'differs') return { status: 'setup-required', reason: 'APA_CONFIGURATION_REQUIRED' };
    if (!input.authorized || !input.authorizationId) return { status: 'await-budget' };
    const runRoot = resolve(root, config.config.paths.runs, input.runId);
    const parseRoot = resolve(root, config.config.paths.parse, input.runId);
    const { assertReadingSourceOutputPath } = await projectModule(codeRoot, 'v3/reading-source-policy.mjs');
    for (const path of [dir, parseRoot, runRoot]) assertReadingSourceOutputPath(path, identified.locations, { tree: true, vaultRoot: root });
    const selected = name => config.dependencies.find(item => item.key === name).path;
    const parser = { runtimeHome: selected('parser.runtime_home'), python: selected('parser.python'), configPath: selected('parser.config_path') };
    job = { ...identified, activation, authorizationId: input.authorizationId, runRoot, parseRoot, parser, codeRoot };
    await mkdir(dir, { recursive: true });
    if (await record(join(dir, 'request.json'), job)) {
      // Detached parser keeps running across an OpenCode backend restart.
      const child = spawn(process.execPath, [entry, 'parse', root, input.runId], {
        cwd: root, stdio: 'ignore', detached: true, windowsHide: true, shell: false,
      });
      try { await new Promise((yes, no) => { child.once('spawn', yes); child.once('error', no); }); }
      catch (error) { await record(join(dir, 'result.json'), { status: 'parse-failed', reason: error.code }); }
      child.unref();
    } else {
      job = await readJson(join(dir, 'request.json'));
      if (job.activation !== activation) fail('APA_PREPARE_ASSOCIATION_CONFLICT');
    }
  }
  const result = await optional(join(dir, 'result.json'));
  if (!result) {
    const started = await optional(join(dir, 'started.json'));
    if (started) {
      try { process.kill(started.pid, 0); } catch (e) {
        if (e.code === 'ESRCH') return { status: 'reconcile', reason: 'APA_ORIGINAL_PARSER_EXITED', job: dir };
        if (e.code !== 'EPERM') throw e;
      }
    } else {
      const info = await lstat(join(dir, 'request.json'));
      if (Date.now() - info.mtimeMs > 30000) return { status: 'reconcile', reason: 'APA_PARSER_START_UNCONFIRMED', job: dir };
    }
    return { status: 'await-parse', job: dir };
  }
  if (result.status !== 'complete') return { ...result, job: dir };
  const resolved = resolveMainLanguage({language:result.language, frozenLanguage:input.frozenLanguage,
    confirmedLanguage:input.language?.source ? input.language.value : null, firstPageHint:input.firstPageHint});
  if (resolved.status) return {...resolved, job:dir};
  const {sourceLanguage} = resolved;
  const { APA_SCIENCE_ROLES } = await projectModule(codeRoot, 'apa-model-policy.mjs');
  const files = result.artifacts.map(item => item.path);
  for (const item of result.artifacts) {
    if ((await fileFingerprint(join(job.parseRoot, item.path))).sha256 !== item.sha256) fail('APA_PARSER_OUTPUT_CHANGED');
  }
  const scientificInput = { profile: 'reading-first-1.0', sources: job.sources, role_artifacts: APA_SCIENCE_ROLES,
    identity: { run_id: input.runId, paper_id: 'pap_' + job.sources[0].sha256.slice(7, 39) },
    context: 'Read the registered source files or completed MinerU content lists assigned to your role. Preserve source page and figure references.' };
  const sciencePayloads = Object.fromEntries(['evidence','methods','results','interpretation'].map(role => [role, {
    parser_files: files.map(path => join(job.parseRoot, path)), external_api_parser_files: files,
    ...(['evidence','methods'].includes(role) ? { visual_source_ids: job.sources.map(source => source.id), external_api_visual_source_ids: job.sources.map(source => source.id) } : {}),
  }]));
  return { status: 'ready', scientificInput, sciencePayloads, sourceLanguage, runRoot: job.runRoot };
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  const [cmd, directory, id] = process.argv.slice(2);
  try {
    if (process.versions.node.split('.')[0] !== '24') fail('APA_NODE_24_REQUIRED');
    const root = await realpath(directory);
    if (cmd === 'parse') await parseJob(root, id);
    else if (cmd === 'prepare') {
      const parts = [];
      for await (const chunk of process.stdin) parts.push(chunk);
      process.stdout.write(JSON.stringify(await prepare(root, JSON.parse(Buffer.concat(parts)))));
    } else fail('APA_PREPARE_COMMAND_INVALID');
  } catch (err) { process.stderr.write(String(err.code ?? err.message)); process.exitCode = 1; }
}
