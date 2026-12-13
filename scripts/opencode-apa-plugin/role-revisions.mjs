import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { plainFile, roleError } from './roles-materials.mjs';

export const revisionFingerprint = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function optional(path) {
  if (!await plainFile(path, { write:true })) throw roleError('APA_ROLE_PATH_DENIED');
  try { return JSON.parse(await readFile(path,'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// Each accepted request has exactly one immutable successor for its version.
// The list doubles as a recovery log if materialization is interrupted.
export async function revisionWork(scope, directory, initial) {
  const identity = [scope.runRoot, scope.actionID, scope.nativePath, scope.revisionInstruction?.sha256];
  const folder = join(directory,'.tmp','opencode-apa-plugin','revisions',revisionFingerprint(identity).slice(7));
  let draftAnchor;
  if (initial === undefined) {
    const anchor = join(folder,'initial.json');
    initial = await optional(anchor);
    if (initial === null) {
      initial = await optional(scope.draftPath ?? scope.nativePath);
      if (initial === null) return null;
      draftAnchor = anchor;
    }
  }
  let value = initial, version = revisionFingerprint(initial), sequence = 0;
  const history = new Map();
  for (;;) {
    const slot = join(folder, String(sequence) + '-' + version.slice(7) + '.json');
    const saved = await optional(slot);
    if (saved === null) return { value, version, slot, history, draftAnchor };
    if (saved.receipt.base_fingerprint !== version || saved.receipt.result_fingerprint !== revisionFingerprint(saved.value)) {
      throw roleError('APA_ROLE_REVISION_RECORD_INVALID');
    }
    history.set(saved.request, saved.receipt);
    value = saved.value;
    version = saved.receipt.result_fingerprint;
    sequence++;
  }
}

export async function persistRevision(work, scope, request, value, receipt, assertFile) {
  const target = scope.draftPath ?? scope.nativePath;
  await assertFile('edit',target);
  await mkdir(dirname(work.slot),{recursive:true});
  if (!await plainFile(work.slot,{write:true})) throw roleError('APA_ROLE_PATH_DENIED');
  if (work.draftAnchor) {
    const temp=work.draftAnchor+'.'+randomUUID();
    await writeFile(temp,JSON.stringify(work.value),{flag:'wx'});
    try { await link(temp,work.draftAnchor); }
    catch (error) {
      if (error.code!=='EEXIST' || revisionFingerprint(await optional(work.draftAnchor))!==work.version) throw error;
    } finally { await unlink(temp); }
  }
  const temporary = work.slot + '.' + randomUUID();
  await writeFile(temporary,JSON.stringify({ request, value, receipt }),{flag:'wx'});
  try {
    await link(temporary,work.slot);
  } catch(error) {
    if (error.code === 'EEXIST') throw roleError('APA_ROLE_REVISION_STALE');
    throw error;
  } finally { await unlink(temporary); }
  await materializeRevision({ nativePath: target },value);
}

export async function materializeRevision(scope,value) {
  const output = scope.nativePath;
  if (!await plainFile(output,{write:true})) throw roleError('APA_ROLE_PATH_DENIED');
  await mkdir(dirname(output),{recursive:true});
  const temporary = output + '.' + randomUUID();
  await writeFile(temporary,JSON.stringify(value),'utf8');
  try { await rename(temporary,output); }
  finally { await unlink(temporary).catch(error=>{if(error.code!=='ENOENT') throw error;}); }
}

export async function nativeRevisionFingerprint(scope) {
  const saved = await optional(scope.draftPath ?? scope.nativePath);
  return saved === null ? null : revisionFingerprint(saved);
}

export function applyFieldUpdates(view,updates) {
  const invalid = (field, value, allowed) => {
    throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID'), {
      details: { field, actual_type: Array.isArray(value) ? 'array' : typeof value, ...(allowed ? { allowed } : {}) },
    });
  };
  if (!Array.isArray(updates) || !updates.length) invalid('field_updates', updates);
  const requests = new Set();
  for (const [index, row] of updates.entries()) {
    const field = `field_updates[${index}]`;
    if (!row || typeof row !== 'object' || !Object.hasOwn(row,'value') || !Array.isArray(row.path) || !row.path.length || requests.has(JSON.stringify(row.path))) invalid(field, row, ['path', 'value']);
    if (Object.keys(row).some(key => !['path', 'value'].includes(key))) invalid(field, row, ['path', 'value']);
    let parent = view;
    for (const [i,token] of row.path.entries()) {
      let key=token;
      if (Array.isArray(parent) && typeof token==='string') {
        const indexes=parent.flatMap((item,index)=>item?.id===token || item?.section_id===token ? [index] : []);
        if (!indexes.length && i===row.path.length-1 && row.value?.id===token) { parent.push(structuredClone(row.value)); break; }
        if (indexes.length!==1) invalid(`${field}.path[${i}]`, token);
        key=indexes[0];
      }
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent,key)
        || (Array.isArray(parent) ? !Number.isSafeInteger(key) || key < 0 : typeof key !== 'string')
        || ['__proto__','prototype','constructor'].includes(key)) invalid(`${field}.path[${i}]`, token,
        i === 0 && parent && typeof parent === 'object' ? Object.keys(parent) : undefined);
      if (i===row.path.length-1) parent[key]=structuredClone(row.value);
      else parent=parent[key];
    }
    requests.add(JSON.stringify(row.path));
  }
  return view;
}
