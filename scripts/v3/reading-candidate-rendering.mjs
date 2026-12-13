import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonicalizeV3Json } from './semantic-package-validator.mjs';

const directory = 'control/candidate-renderings';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function reference(bytes) {
  const sha256 = digest(bytes);
  return { path: directory + '/' + sha256.slice(7) + '.json', sha256, byte_length: bytes.length };
}

function invalid(path) {
  throw Object.assign(new Error('READING_FIRST_CANDIDATE_RENDERING_INVALID'), {
    code: 'READING_FIRST_CANDIDATE_RENDERING_INVALID', details: { path },
  });
}

export function readCandidateRendering(runRoot, ref) {
  if (!/^sha256:[a-f0-9]{64}$/.test(ref?.sha256) || ref.path !== directory + '/' + ref.sha256.slice(7) + '.json') invalid(ref?.path);
  const path = resolve(runRoot, ref.path);
  try {
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) invalid(path);
    const bytes = readFileSync(path);
    if (bytes.length !== ref.byte_length || digest(bytes) !== ref.sha256) invalid(path);
    return bytes;
  } catch { invalid(path); }
}

export function storeCandidateRendering(runRoot, rendering) {
  const bytes = Buffer.from(canonicalizeV3Json(rendering));
  const ref = reference(bytes), path = resolve(runRoot, ref.path);
  for (const folder of [resolve(runRoot, 'control'), dirname(path)]) {
    try { mkdirSync(folder); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (realpathSync(folder) !== folder || !lstatSync(folder).isDirectory()) invalid(folder);
  }
  const staged = join(dirname(path), randomUUID() + '.tmp');
  writeFileSync(staged, bytes, { flag: 'wx' });
  try {
    try { linkSync(staged, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    readCandidateRendering(runRoot, ref);
  } finally { unlinkSync(staged); }
  return ref;
}

// Compare verified checkpoints across the inline-to-reference transition.
export function candidateInventoryIdentity(row) {
  if (!Object.hasOwn(row, 'rendering')) return row;
  if (Object.hasOwn(row, 'rendering_ref')) invalid(row.rendering_ref?.path);
  const { rendering, ...inventory } = row;
  return { ...inventory, rendering_ref: reference(Buffer.from(canonicalizeV3Json(rendering))) };
}

export function verifyCandidateRenderings(runRoot, inventories) {
  for (const row of inventories ?? []) {
    if (Object.hasOwn(row, 'content_ref')) {
      if (row.content_ref?.sha256 !== row.presentation_fingerprint) invalid(row.content_ref?.path);
      readCandidateRendering(runRoot, row.content_ref);
    }
    if (!Object.hasOwn(row, 'rendering_ref')) continue;
    if (Object.hasOwn(row, 'rendering')) invalid(row.rendering_ref?.path);
    readCandidateRendering(runRoot, row.rendering_ref);
  }
}
