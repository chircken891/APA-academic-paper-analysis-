import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, isAbsolute } from 'node:path';
import { lstat, readFile, realpath, link, writeFile, unlink } from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { inspectReadingFirstPublicationSource } from './reading-first-runtime.mjs';
import { integratorVisualResources } from './reading-first-publication.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fail = (code, details) => { throw Object.assign(new Error(code), {code, details}); };
const resource = (path, source) => ({path, source_path:source.path, sha256:source.sha256, byte_length:source.byte_length});
const sameBytes = (a,b) => a.sha256 === b.sha256 && a.byte_length === b.byte_length;
const normalize = name => name.normalize('NFC').toLowerCase();

// A stored mapping is an index, never an authority. Each cached edge must still
// agree with the current frozen receipts and with the exact reviewed target set.
function verifiedIndex(data, saved) {
  const locations = data.recipe.binding?.configured_setup?.source_locations ?? data.sources.map(source => ({
    ...source, source_id:source.id, vault_path:data.presentation.sources?.find(row => row.id === source.id)?.path,
  }));
  const manifest = data.results_resource_manifest;
  if (!manifest || !Array.isArray(saved.resources)) return false;
  const targets = new Set(data.candidate.assetPaths);
  for (const asset of data.candidate.generated_assets ?? []) targets.delete(asset.path);
  const registered = new Map(data.source_bindings.map(row => [row.path,row]));
  const indexed = new Map(saved.resources.map(row => [row.path,row]));
  if (targets.size !== indexed.size || indexed.size !== saved.resources.length
    || indexed.size !== locations.length + manifest.resources.length) return false;
  const matches = (path, absolute, expected) => {
    const row = indexed.get(path), file = registered.get(absolute);
    return targets.delete(path) && row && Object.keys(row).length === 4 && file && row.source_path === absolute
      && sameBytes(file,expected) && sameBytes(row,expected);
  };
  const originals = new Map(data.sources.map(row => [row.id,row]));
  for (const location of locations) {
    const source = originals.get(location.source_id);
    if (!source || source.path !== location.path || !sameBytes(location,source)
      || !matches(location.vault_path,source.path,source)) return false;
  }
  const repairs = new Map((manifest.resource_repair?.resources ?? []).map(row => [row.id,row]));
  const visuals = new Map((data.candidate.visual_resources ?? data.presentation.visuals).map(row => [row.id,row]));
  if (visuals.size !== manifest.resources.length) return false;
  for (const original of manifest.resources) {
    const row = repairs.get(original.id) ?? original;
    const parent = originals.get(row.source_id), shown = visuals.get(row.id);
    if (!parent || parent.path !== row.parent.path || parent.sha256 !== row.parent.sha256
      || shown?.path !== row.path || shown.source_id !== row.source_id || !same(shown.locator,row.locator)
      || !matches(row.path,row.source_path,row)) return false;
  }
  return !targets.size;
}

function handoffPath(root, basis) {
  return join(root, 'resource-handoff-' + sha(JSON.stringify([basis.review, basis.candidate])).slice(7) + '.json');
}

async function savedHandoff(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path || stat.size > 16 * 1024 * 1024) {
      fail('RF_PUBLICATION_HANDOFF_CHANGED', {path});
    }
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('RF_PUBLICATION_HANDOFF_CHANGED', {path});
  }
}

function basisFor(data, root) {
  const setup = data.recipe.binding?.configured_setup;
  return {
    schema_version:'reading-resource-handoff-1.0', vault_root:root, run_id:data.identity.run_id,
    paper_id:data.identity.paper_id, profile:setup?.instruction_profile ?? null,
    revision:setup?.revision_submission_profile ?? null, review:data.reading_review_fingerprint,
    candidate:data.candidate.presentation_fingerprint, review_receipt:data.review_receipt,
    unresolved_minor_issues:data.unresolved_minor_issues ?? [], sources:data.sources,
    enrichment_sources:data.enrichment_sources, generated_assets:(data.candidate.generated_assets ?? []).map(row => row.path),
    manifest:data.results_resource_manifest ?? null,
    dependencies:sha(JSON.stringify([data.source_bindings, data.tool_bindings])),
  };
}

// Explicit input can locate a legacy asset, but cannot register it or supply its authority.
async function matchResources(data, basis, supplied, approvals, saved) {
  const issues = [], expected = new Map(), ids = new Map(), seen = new Set();
  const setup = data.recipe.binding?.configured_setup;
  const targets = new Set(data.candidate.assetPaths.filter(path => !basis.generated_assets.includes(path)));
  const catalog = data.presentation;
  const declared = new Map((catalog?.sources ?? []).map(row => [row.id, row.path]));
  const add = (id, row) => {
    if (expected.has(row.path)) issues.push({kind:'duplicate', id, path:row.path});
    ids.set(row.path,id);
    expected.set(row.path,row);
  };
  for (const [index, source] of data.sources.entries()) {
    const location = setup?.source_locations?.find(row => row.source_id === source.id);
    const path = location?.vault_path ?? declared.get(source.id) ?? (index === 0 ? catalog?.source_pdf : undefined);
    if (location && (source.path !== location.path || !sameBytes(location,source))) {
      issues.push({kind:'source_mismatch',id:source.id,path,expected:source,actual:location});
    }
    if (path && (location || targets.has(path))) add(source.id, resource(path,source));
  }
  const manifest = basis.manifest;
  const visuals = data.candidate.visual_resources ?? catalog?.visuals ?? [];
  const registered = manifest || visuals.some(v => v.source_id && !v.sha256)
    ? await integratorVisualResources(data,[...expected.values()]) : [];
  const seenIds = new Set();
  for (const visual of registered) {
    if (visual.id && seenIds.has(visual.id)) issues.push({kind:'duplicate',id:visual.id,path:visual.path});
    if (visual.id) seenIds.add(visual.id);
    const shown = visuals.filter(row => row.path === visual.path);
    const parent = data.sources.find(row => row.id === visual.source_id);
    if (shown.length !== 1 || !parent || parent.sha256 !== visual.source_sha256
      || shown[0].source_id !== visual.source_id
      || manifest && (shown[0].id !== visual.id || !same(shown[0].locator,visual.locator))
      || ![parent.path,declared.get(parent.id)].includes(visual.source_path)) {
      issues.push({kind:'parent_mismatch',id:visual.id,path:visual.path,
        expected:{source_id:shown[0]?.source_id,sha256:parent?.sha256,path:parent?.path},
        actual:{source_id:visual.source_id,sha256:visual.source_sha256,path:visual.source_path}});
      continue;
    }
    if (visual.image_source_path) add(visual.id ?? shown[0].id, {path:visual.path,source_path:visual.image_source_path,
      sha256:visual.sha256,byte_length:visual.byte_length});
  }
  for (const path of targets) {
    if (expected.has(path)) continue;
    const visual = registered.find(row => row.path === path) ?? visuals.find(row => row.path === path);
    const matches = data.presentation_assets.filter(row => visual?.sha256 ? sameBytes(row,visual)
      : data.presentation_assets.length === 1 && targets.size - expected.size === 1);
    const input = supplied?.find(row => row.path === path);
    const exact = input && matches.find(row => row.path === input.source_path);
    const asset = exact ?? (matches.length === 1 ? matches[0] : null);
    if (asset) add(visual?.id,resource(path,asset));
    else if (input && (approvals?.length || visual?.sha256 && sameBytes(input,visual))) {
      // The original approval and asset checks still run in resourceBindings.
      add(visual?.id,input);
    } else issues.push({kind:matches.length ? 'ambiguous' : 'missing',id:visual?.id,path,expected:visual?.sha256 ?? 'registered source'});
  }
  const rows = supplied ?? saved?.resources ?? [...expected.values()];
  if (!Array.isArray(rows)) fail('RF_PUBLICATION_RESOURCES_REQUIRED');
  for (const row of rows) {
    const path = row?.path, target = expected.get(path), id = ids.get(path);
    if (typeof path !== 'string') fail('RF_PUBLICATION_RESOURCE_INVALID');
    if (seen.has(normalize(path))) issues.push({kind:'duplicate',id,path});
    seen.add(normalize(path));
    if (!target) issues.push({kind:'extra',path,actual:row});
    else if (target.source_path !== row.source_path || !sameBytes(target,row)) {
      issues.push({kind:'source_mismatch',id,path,expected:target,actual:row});
    }
  }
  for (const [path, target] of expected) {
    const id = ids.get(path);
    if (!rows.some(row => row.path === path)) issues.push({kind:'missing',id,path,expected:target});
    if (!isAbsolute(target.source_path ?? '') || !data.source_bindings.some(row => row.path === target.source_path && sameBytes(row,target))) {
      if (supplied && !manifest) continue;
      issues.push({kind:'unregistered',id,path,actual:target});
      continue;
    }
    try {
      const bytes = await readFile(target.source_path);
      const actual = {sha256:sha(bytes),byte_length:bytes.length};
      if (!sameBytes(actual,target)) issues.push({kind:'changed',id,path,expected:target,actual});
    } catch (error) { issues.push({kind:'unreadable',id,path,expected:target,actual:error.code}); }
  }
  if (saved && (!same(saved.resources,[...expected.values()]) || !supplied && issues.length)) fail('RF_PUBLICATION_HANDOFF_CHANGED', {issues});
  if (issues.length) {
    const code = issues.some(row => ['source_mismatch','parent_mismatch','unregistered'].includes(row.kind))
      ? 'RF_PUBLICATION_RESOURCE_UNREGISTERED' : 'RF_PUBLICATION_RESOURCE_INVENTORY_INCOMPLETE';
    fail(code, {run:basis.run_id,issues});
  }
  return rows;
}

// A completed run can be rebound after its immutable resource index was sealed.
// Reconstruct the exact old digest with today's source bindings and the approved old tools.
async function matchesReboundHandoff(data, basis, saved) {
  const { execution_runtime: current, artifact_root: runRoot, binding } = data.recipe;
  if (!current || data.origin !== 'live' || !saved?.dependencies
    || !same(saved, { ...basis, dependencies:saved.dependencies })) return false;
  const { readVerifiedReadingSessionRebindHistory } = await import('./reading-session.mjs');
  const { snapshotPublicationTools } = await import('./reading-first-publish.mjs');
  const location = { repoRoot:basis.vault_root, runId:basis.run_id, runRoot };
  const history = await readVerifiedReadingSessionRebindHistory({ ...location, expectedBinding:binding });
  if (!same(history.at(-1)?.current,current)
    || !same(await snapshotPublicationTools(current,location,binding),data.tool_bindings)) return false;
  for (const {previous} of history.reverse()) {
    const tools = await snapshotPublicationTools(previous,location,binding);
    if (sha(JSON.stringify([data.source_bindings,tools])) === saved.dependencies) return true;
  }
  return false;
}

export async function resolvePublicationResources({ source, vaultRoot, run, resources, presentationAssetRegistrations }) {
  const start = performance.now();
  const data = await inspectReadingFirstPublicationSource(source);
  const verified = performance.now();
  const root = resolve(vaultRoot);
  const setup = data.recipe.binding?.configured_setup;
  if (data.identity.run_id !== run || setup?.knowledge_registry?.vault_root && resolve(setup.knowledge_registry.vault_root) !== root) {
    fail('RF_ONE_STEP_RUN_MISMATCH');
  }
  const basis = basisFor(data,root);
  const path = data.recipe.artifact_root && handoffPath(data.recipe.artifact_root,basis);
  const saved = path && await savedHandoff(path);
  const serializedBasis = JSON.parse(JSON.stringify(basis));
  const rebound = saved && !same(saved.basis,serializedBasis);
  if (rebound && !await matchesReboundHandoff(data,serializedBasis,saved.basis)) fail('RF_PUBLICATION_HANDOFF_CHANGED', {path});
  const cached = saved && !rebound && !resources && verifiedIndex(data,saved);
  const rows = cached ? saved.resources : await matchResources(data,basis,resources,presentationAssetRegistrations,saved);
  return {resources:rows,identity:data.identity,profile:basis.profile,unresolved_minor_issues:basis.unresolved_minor_issues,
    basis, path, ...(rebound ? {sealedBasis:saved.basis} : {}), metrics:{reviewed_content_reused:Number(Boolean(data.reviewed_content_reused)),verified_ms:verified-start, resources_ms:performance.now()-verified, reused:Number(Boolean(cached)), assembled:Number(!cached),
      peak_rss_kb:process.resourceUsage().maxRSS}};
}

// Only the completing session creates a handoff. Frozen older sessions remain read only.
export async function persistReadingResourceHandoff({source,vaultRoot,run,runRoot}) {
  const {path,basis,sealedBasis,resources,metrics} = await resolvePublicationResources({source,vaultRoot,run});
  if (!path || path !== handoffPath(resolve(runRoot),basis) || await realpath(runRoot) !== resolve(runRoot)) fail('RF_ONE_STEP_RUN_MISMATCH');
  const bytes = Buffer.from(JSON.stringify({basis:sealedBasis ?? basis,resources}) + '\n');
  if (!metrics.reused && !await savedHandoff(path)) {
    const temp = path + '.' + randomUUID();
    await writeFile(temp,bytes,{flag:'wx'});
    try { await link(temp,path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(temp); }
  }
  if (!(await readFile(path)).equals(bytes)) fail('RF_PUBLICATION_HANDOFF_CHANGED',{path});
  return {path,sha256:sha(bytes),byte_length:bytes.length};
}

